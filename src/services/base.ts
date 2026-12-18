import { VehicleStatus } from 'bluelinky/dist/interfaces/common.interfaces';
import { Vehicle } from 'bluelinky/dist/vehicles/vehicle';
import {
  Characteristic,
  Logger,
  PlatformAccessory,
  Service,
  WithUUID,
} from 'homebridge';
import { HyundaiConfig } from '../config';
import { HyundaiPlatform } from '../platform';
import { VehicleAccessory } from '../platformAccessory';
import { UsCommandClient } from './usCommandClient';
import { describeError } from '../util';

export abstract class HyundaiService {
  protected readonly accessory: PlatformAccessory;
  protected readonly vehicle: Vehicle;
  protected readonly platform: HyundaiPlatform;
  protected readonly Characteristic: typeof Characteristic;
  protected readonly log: Logger;
  protected readonly config: HyundaiConfig;

  constructor(protected readonly va: VehicleAccessory) {
    this.accessory = this.va.accessory;
    this.vehicle = this.va.vehicle;
    this.platform = this.va.platform;
    this.Characteristic = this.platform.Characteristic;
    this.log = this.platform.log;
    this.config = <HyundaiConfig>this.platform.config;
    // Contain failures to the service that caused them. EventEmitter
    // propagates a throwing listener synchronously, so without this a single
    // bad reading would stop the remaining services from seeing the update at
    // all, and would surface inside the status fetch's own catch - logged as
    // a fetch failure and backing polling off for up to an hour.
    this.va.on('update', (status: VehicleStatus, readStartedAt?: number) => {
      try {
        this.setCurrentState(status, readStartedAt ?? Date.now());
      } catch (error) {
        this.log.error(
          `Failed to apply status update to ${this.name}`,
          describeError(error),
        );
      }
    });
  }

  // bluelinky's US command methods (lock/unlock/start/stop) return success as
  // soon as Hyundai's backend accepts the request into its queue - they never
  // confirm the vehicle actually executed it. On newer vehicles that leaves
  // the command stuck "pending" instead of taking effect. For the US region
  // only, route commands through UsCommandClient instead, which polls for
  // real completion. Other regions keep using bluelinky's built-in methods.
  //
  // Held on the vehicle rather than per service, so the lock and the ignition
  // share one telematics-generation lookup instead of each performing (and
  // caching) their own.
  protected get usCommandClient(): UsCommandClient | undefined {
    return this.va.usCommandClient;
  }

  protected get service(): Service {
    return (
      this.accessory.getService(this.name) ||
      this.accessory.addService(
        this.platform.Service[this.serviceType],
        this.name,
        this.name,
      )
    );
  }

  abstract name: string;
  abstract serviceType: string;
  abstract initService(): void;
  // `readStartedAt` is when the read that produced this status began, so a
  // service can tell a reading taken before its last command from one taken
  // after it.
  abstract setCurrentState(status: VehicleStatus, readStartedAt: number): void;

  // What HomeKit last had for a characteristic - restored from Homebridge's
  // cache at startup. Get handlers answer with this until the first status
  // arrives: computing an answer from no data overwrote a good cached value
  // with a made-up one (0% and "low battery", or an unlocked target) on
  // every restart, and for as long as status reads kept failing.
  protected cachedValue<T>(
    characteristic: WithUUID<{ new (): Characteristic }>,
    fallback: T,
  ): T {
    const value = this.service.getCharacteristic(characteristic).value;
    return value === null || value === undefined ? fallback : (value as T);
  }

  // The highest range seen, kept in the accessory's cached context so it
  // survives a restart. It used to live only in memory, so with no maxRange
  // configured the gauge snapped back to 100% after every restart, whatever
  // was in the tank. Held outside context.device, which is replaced with
  // Hyundai's vehicle record on every start.
  protected get learnedMaxRange(): number | undefined {
    const learned = Number(this.accessory.context.learnedMaxRange);
    return Number.isFinite(learned) && learned > 0 ? learned : undefined;
  }

  protected rememberMaxRange(range: number): void {
    if (!(range > (this.learnedMaxRange ?? 0))) {
      return;
    }
    this.accessory.context.learnedMaxRange = range;
    this.platform.api?.updatePlatformAccessories([this.accessory]);
  }

  // A configured maxRange wins; otherwise the best range seen so far.
  protected get startingMaxRange(): number | undefined {
    const configured = Number(this.accessory.context.device?.maxRange);
    return Number.isFinite(configured) && configured > 0
      ? configured
      : this.learnedMaxRange;
  }
}

// Outside the US, commands go through bluelinky, whose HTTP client has no
// timeout. A command that never returns would keep the service's "command in
// progress" guard up for good, refusing every later command until Homebridge
// restarted. Generous, since some regions confirm before returning.
export const COMMAND_TIMEOUT_MS = 1000 * 60 * 3;

// Backstop for a US command. UsCommandClient bounds each of its own steps
// (requests, token refresh, the two minutes it follows a transaction, the
// fallback status check), so this should never fire - it exists so that a
// step someone later forgets to bound cannot lock the vehicle's commands.
export const US_COMMAND_TIMEOUT_MS = 1000 * 60 * 8;

// Commands acknowledge HomeKit as soon as the request is accepted and then
// keep confirming in the background, so the success and failure paths can
// both end up calling back. HomeKit throws if a characteristic callback fires
// twice, so make sure only the first one counts.
export function once(cb): (reason?) => void {
  let called = false;
  return reason => {
    if (called) {
      return;
    }
    called = true;
    cb(reason ?? null);
  };
}

// Percentage characteristics take whole numbers from 0 to 100. A range ratio
// produces fractions, and range briefly exceeding the learned maximum would
// push it past 100, both of which the characteristic rejects.
export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(100, Math.round(value)));
}
