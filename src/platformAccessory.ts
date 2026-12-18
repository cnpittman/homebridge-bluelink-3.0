import { VehicleStatus } from 'bluelinky/dist/interfaces/common.interfaces';
import { Vehicle } from 'bluelinky/dist/vehicles/vehicle';
import AmericanVehicle from 'bluelinky/dist/vehicles/american.vehicle';
import { EventEmitter } from 'events';
import { PlatformAccessory } from 'homebridge';

import { HyundaiConfig } from './config';
import { HyundaiPlatform } from './platform';
import initServices from './services';
import { UsCommandClient } from './services/usCommandClient';
import { brandName, describeError, withTimeout } from './util';

// Two very different reads share one endpoint:
//
//   REFRESH: false  reads Hyundai's server-side cache. It never contacts the
//                   vehicle, so it costs no 12V battery and is quick. The
//                   vehicle reports in on its own whenever something happens
//                   to it, so the cache is usually fresh well before we ask.
//
//   REFRESH: true   wakes the telematics unit over cellular. It drains the
//                   12V battery, takes 20-60s, and counts against Hyundai's
//                   daily remote-request limits.
//
// So poll the cache often enough for HomeKit to keep up, and force a real
// refresh rarely or never. Polling the cache hourly - as this used to - is
// what made HomeKit lag behind the Bluelink app: the data was already there,
// nobody was reading it.
const DEFAULT_STATUS_INTERVAL_MIN = 15;
const MIN_STATUS_INTERVAL_MIN = 5;
// Forced refreshes are off unless asked for, and are floored well above the
// cached interval so they cannot be turned into a battery drain by accident.
const DEFAULT_FORCE_REFRESH_INTERVAL_MIN = 0;
const MIN_FORCE_REFRESH_INTERVAL_MIN = 60;
// A week. Timers cannot hold a delay past 2^31-1 ms (about 35,791 minutes):
// Node replaces a longer one with 1 ms, turning a very long interval into a
// poll on every tick.
const MAX_INTERVAL_MIN = 60 * 24 * 7;

// If Hyundai is erroring, back off rather than keeping to the schedule -
// doubling up to an hour, reset by the first success.
const INITIAL_BACKOFF_MS = 1000 * 60;
const MAX_BACKOFF_MS = 1000 * 60 * 60;

// Backstop for a status read that never finishes. A forced refresh takes up
// to a minute, and the US client may also refresh its token and look up the
// telematics generation first, so allow well beyond that.
const STATUS_TIMEOUT_MS = 1000 * 60 * 5;

// config.json is hand-editable, so a value here can be a string, or nonsense.
// Anything not a usable number falls back to the default: NaN would otherwise
// reach setInterval, which treats it as zero and polls on every tick.
function minutesFromConfig(value: unknown, fallback: number): number {
  const minutes = Number(value);
  if (value === undefined || value === null || !Number.isFinite(minutes)) {
    return fallback;
  }
  return minutes;
}

export class VehicleAccessory extends EventEmitter {
  private isFetching = false;
  // A post-command read requested while another read was running, to be
  // made once that one finishes. See fetchStatus.
  private queuedFetch?: { force: boolean };
  private backoffUntil = 0;
  private backoffMs = 0;
  private _usCommandClient?: UsCommandClient;

  // bluelinky's US command methods report success as soon as Hyundai accepts
  // a request into its queue, and on newer vehicles they never reach the car
  // at all - see UsCommandClient. For the US region only, commands go through
  // that instead. One per vehicle, shared by every service, so the telematics
  // generation is looked up and cached once.
  get region(): string | undefined {
    return (this.vehicle as AmericanVehicle).region;
  }

  // Whether a status read is under way or waiting its turn.
  get reading(): boolean {
    return this.isFetching || !!this.queuedFetch;
  }

  get usCommandClient(): UsCommandClient | undefined {
    // bluelinky's Vehicle.region is typed as its REGIONS enum, but the enum's
    // values are just the region code strings ('US' | 'CA' | 'EU') - comparing
    // against the literal avoids a runtime require() into bluelinky's
    // internals for something that is only ever used as a type elsewhere.
    if (this.region !== 'US') {
      return undefined;
    }
    if (!this._usCommandClient) {
      this._usCommandClient = new UsCommandClient(
        this.vehicle as AmericanVehicle,
        this.platform.log,
      );
    }
    return this._usCommandClient;
  }

  constructor(
    public readonly platform: HyundaiPlatform,
    public readonly accessory: PlatformAccessory,
    public readonly vehicle: Vehicle,
  ) {
    super();
    this.setInformation();
    initServices(this);
    this.fetchStatus();
    this.schedulePolling();
  }

  private schedulePolling(): void {
    const config = <HyundaiConfig>this.platform.config;

    const statusMinutes = Math.min(
      MAX_INTERVAL_MIN,
      Math.max(
        MIN_STATUS_INTERVAL_MIN,
        minutesFromConfig(config.statusInterval, DEFAULT_STATUS_INTERVAL_MIN),
      ),
    );
    this.platform.log.debug(
      `Reading cached status every ${statusMinutes} minutes`,
    );
    const cachedTimer = setInterval(
      () => this.fetchStatus(false),
      statusMinutes * 60 * 1000,
    );

    const forceMinutes = minutesFromConfig(
      config.forceRefreshInterval,
      DEFAULT_FORCE_REFRESH_INTERVAL_MIN,
    );
    let forceTimer: NodeJS.Timeout | undefined;
    if (forceMinutes > 0) {
      const minutes = Math.min(
        MAX_INTERVAL_MIN,
        Math.max(MIN_FORCE_REFRESH_INTERVAL_MIN, forceMinutes),
      );
      this.platform.log.info(
        `Forcing a live vehicle refresh every ${minutes} minutes. This wakes ` +
          'the car and uses its 12V battery - cached reads alone are enough ' +
          'for most setups.',
      );
      forceTimer = setInterval(
        () => this.fetchStatus(true),
        minutes * 60 * 1000,
      );
    }

    // Don't hold Homebridge open on these when it is shutting down.
    cachedTimer.unref?.();
    forceTimer?.unref?.();
  }

  // `afterCommand` is for the read that follows a command, which is what
  // corrects HomeKit to what the car actually did. Routine polls are simply
  // dropped while another read is running or while backing off, but this one
  // must not be: a read already in flight may have started before the
  // command took effect, and skipping it left the tile showing the old state
  // until the next poll, up to an hour away while backing off.
  fetchStatus(force = false, afterCommand = false): void {
    if (this.isFetching) {
      if (afterCommand) {
        this.queuedFetch = { force: force || !!this.queuedFetch?.force };
      }
      return;
    }
    if (!afterCommand && Date.now() < this.backoffUntil) {
      this.platform.log.debug(
        'Skipping status fetch, backing off after errors',
      );
      return;
    }

    this.isFetching = true;
    const startedAt = Date.now();
    // US status reads go through the same client as commands, whose headers
    // Hyundai still answers - see UsCommandClient.status. Other regions keep
    // bluelinky's.
    const read = this.usCommandClient
      ? this.usCommandClient.status(force)
      : this.vehicle.status({ refresh: force, parsed: true });
    withTimeout(read, STATUS_TIMEOUT_MS, 'Status read')
      .then(response => {
        this.platform.log.debug('Received status update', response);
        this.backoffMs = 0;
        this.backoffUntil = 0;
        this.emit('update', <VehicleStatus>response, startedAt);
      })
      .catch(error => {
        this.backoffMs = this.backoffMs
          ? Math.min(this.backoffMs * 2, MAX_BACKOFF_MS)
          : INITIAL_BACKOFF_MS;
        this.backoffUntil = Date.now() + this.backoffMs;
        this.platform.log.error(
          `Status fetch error, retrying in ${Math.round(
            this.backoffMs / 1000,
          )}s`,
          // As text, never the error itself - see describeError.
          describeError(error),
        );
      })
      .finally(() => {
        this.isFetching = false;
        const queued = this.queuedFetch;
        this.queuedFetch = undefined;
        if (queued) {
          this.fetchStatus(queued.force, true);
        }
      });
  }

  setInformation(): void {
    this.accessory
      ?.getService(this.platform.Service.AccessoryInformation)
      ?.setCharacteristic(
        this.platform.Characteristic.Manufacturer,
        brandName(this.platform.config.credentials?.brand),
      )
      .setCharacteristic(
        this.platform.Characteristic.Model,
        // Not every account gives a vehicle a name, and HomeKit rejects an
        // empty one.
        this.accessory.context.device.name || this.accessory.context.device.vin,
      )
      .setCharacteristic(
        this.platform.Characteristic.SerialNumber,
        this.accessory.context.device.vin,
      );
  }
}
