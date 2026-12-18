import { Logger } from 'homebridge';
import {
  COMMAND_TIMEOUT_MS,
  HyundaiService,
  US_COMMAND_TIMEOUT_MS,
  once,
} from './base';
import { describeError, withTimeout } from '../util';
import {
  VehicleStartOptions,
  VehicleStatus,
} from 'bluelinky/dist/interfaces/common.interfaces';

// Remote start runs for 1-10 minutes; the original plugin's README notes that
// anything outside that range makes the start fail. Its settings UI
// nonetheless defaulted the run time to 15, so a remote start configured with
// the defaults asked for a duration the vehicle would refuse.
const MIN_RUN_MINUTES = 1;
const MAX_RUN_MINUTES = 10;

// Cabin temperature ranges bluelinky accepts outside the US, in Celsius and
// half-degree steps. Anything else is not in its lookup table and is sent as
// a garbage temperature code.
const CELSIUS_RANGE = { EU: { min: 14, max: 30 }, CA: { min: 16, max: 32 } };
const DEFAULT_CELSIUS = 21;

export class Ignition extends HyundaiService {
  private isOn?: boolean;
  private unshownChange = false;
  private _shouldTurnOn?: boolean;
  private resetTimer?: NodeJS.Timeout;
  private commandInFlight = false;
  private commandFinishedAt = 0;
  private remoteStart: VehicleStartOptions = {
    igniOnDuration: MAX_RUN_MINUTES,
  };
  name = 'Ignition';
  serviceType = 'Switch';

  initService(): void {
    const { On } = this.Characteristic;
    // Checked once here rather than on each start, so a bad value shows up
    // in the startup log instead of only when a start is attempted.
    this.remoteStart = sanitizeRemoteStart(this.config.remoteStart, this.log);
    this.service
      ?.getCharacteristic(On)
      // The pending request first, as everywhere else. Answering with the
      // last reading while a start was in flight flipped the switch back
      // off on every device the moment anything read the accessory.
      .on('get', cb => cb(null, this.shownState))
      .on('set', (value, cb) => {
        // Do exactly what HomeKit asked for. This used to ignore the
        // requested value and toggle the current state instead, so switching
        // off while the engine already read as off computed the opposite and
        // remote started the car.
        const shouldTurnOn = !!value;

        // Hyundai only tracks one outstanding remote request per vehicle, so
        // a second command while one is in flight would just be refused.
        // Note this must still call back - the previous guard returned
        // without calling cb, which left HomeKit waiting until it gave up
        // and showed "No Response".
        if (this.commandInFlight) {
          this.log.info(
            `Ignoring ${shouldTurnOn ? 'start' : 'stop'} - a command is ` +
              'already in progress for this vehicle',
          );
          cb(null);
          // As for the lock: HomeKit records the acknowledged write, so put
          // the switch back to what the command in flight is doing.
          setImmediate(() =>
            this.service?.updateCharacteristic(On, this.shownState),
          );
          return;
        }

        this.shouldTurnOn = shouldTurnOn;
        this.send(shouldTurnOn, cb);
      });
  }
  private send(shouldTurnOn: boolean, cb): void {
    const label = shouldTurnOn ? 'Start' : 'Stop';
    this.log.info(`${shouldTurnOn ? 'Starting' : 'Stopping'} Vehicle`);
    const respond = once(cb);
    this.commandInFlight = true;

    const us = this.usCommandClient;
    const command = us
      ? withTimeout(
          shouldTurnOn
            ? us.start(this.remoteStart, () => respond(null))
            : us.stop(() => respond(null)),
          US_COMMAND_TIMEOUT_MS,
          label,
        ).then(() => false)
      : withTimeout(
          shouldTurnOn
            ? this.vehicle.start(
                forRegion(this.remoteStart, this.va.region, this.log),
              )
            : this.vehicle.stop(),
          COMMAND_TIMEOUT_MS,
          label,
        ).then(response => {
          this.log.info(`${label} Response`, response);
          respond(null);
          return true;
        });

    command
      // The read that shows what the car did - see Lock.send for why the US
      // reads Hyundai's cache and other regions ask the vehicle.
      .then(force => {
        this.commandFinished();
        this.va.fetchStatus(force, true);
      })
      .catch(reason => {
        this.log.error(`${label} Fail`, describeError(reason));
        // Always as an error: bluelinky's Canadian client can reject with
        // undefined, which HomeKit would be told was a success.
        respond(
          reason instanceof Error ? reason : new Error(describeError(reason)),
        );
        this.commandFinished();
        // Nothing was sent, so stop reporting the requested state.
        this.settle();
      });
  }

  setCurrentState(status: VehicleStatus, readStartedAt: number): void {
    const ignition = status.engine?.ignition;
    // A status with no ignition reading says nothing about the engine.
    const changed = typeof ignition === 'boolean' && ignition !== this.isOn;
    if (changed) {
      this.isOn = ignition;
      this.log.info(`Vehicle is ${this.isOn ? 'On' : 'Off'}`);
      this.unshownChange = true;
    }

    // Leave the switch alone until the command resolves, otherwise a routine
    // status poll landing mid-command flips it back before the car has acted.
    if (this.commandInFlight) {
      return;
    }
    // Nor for a read that began before the command finished - it can carry
    // the state from before the car acted. See Lock.setCurrentState.
    if (readStartedAt < this.commandFinishedAt) {
      return;
    }

    this.settle();
  }

  // What the switch should show: the request in flight, else the reading.
  // Before any status has arrived, what HomeKit already had - see
  // cachedValue.
  private get shownState(): boolean {
    return (
      this._shouldTurnOn ??
      this.isOn ??
      !!this.cachedValue(this.Characteristic.On, false)
    );
  }

  // Push even when the reading has not changed. A command the vehicle never
  // carried out leaves HomeKit showing the state that was requested, and
  // since the reading did not change there would otherwise be nothing to
  // correct it - the switch stays stuck on.
  private settle(): void {
    const pending = this._shouldTurnOn;
    this._shouldTurnOn = undefined;
    // A change seen while the switch was being left alone still has to be
    // shown once it no longer is.
    const changed = this.unshownChange;
    this.unshownChange = false;
    if (changed || (pending !== undefined && pending !== this.shownState)) {
      this.service?.updateCharacteristic(
        this.Characteristic.On,
        this.shownState,
      );
    }
  }

  private commandFinished(): void {
    this.commandInFlight = false;
    this.commandFinishedAt = Date.now();
    // Start the reset over from here, so there is always one after the
    // command - the one armed when it was sent may have come and gone while
    // it was still in flight.
    this.scheduleReset();
  }

  get shouldTurnOn(): boolean | undefined {
    return this._shouldTurnOn;
  }
  set shouldTurnOn(value: boolean | undefined) {
    this._shouldTurnOn = value;
    this.scheduleReset();
  }

  // Check on status & reset after 1 minute. Replaces any timer already
  // pending rather than stacking another one per command.
  private scheduleReset(): void {
    if (this.resetTimer) {
      clearTimeout(this.resetTimer);
    }
    this.resetTimer = setTimeout(() => {
      this.resetTimer = undefined;
      // Commands routinely take longer than this to resolve. Clearing the
      // pending state underneath one left its completion nothing to compare
      // the vehicle's reading against, so a start the car never carried out
      // stayed showing On. commandFinished() re-arms this once it resolves.
      if (this.commandInFlight) {
        return;
      }
      // Nor while the read made after the command is still out. Settling
      // here would put back the reading from before the car acted, only for
      // that read to correct it moments later. Every read is bounded, so
      // this ends; if it fails, the next pass settles.
      if (this.va.reading) {
        this.scheduleReset();
        return;
      }
      this.settle();
      // As a post-command read, so backoff cannot drop it - see Lock.
      this.va.fetchStatus(false, true);
    }, 1000 * 60);
    this.resetTimer.unref?.();
  }
}

// Bring the configured run time into the range remote start accepts, rather
// than sending a value the vehicle will refuse. A missing one gets the
// longest run, which is the settings UI's default and what bluelinky uses
// when none is given; so does anything that isn't a number.
function sanitizeRemoteStart(
  options: VehicleStartOptions | undefined | null,
  log: Logger,
): VehicleStartOptions {
  const given = options && typeof options === 'object' ? options : undefined;
  const configured = given?.igniOnDuration;
  if (configured === undefined || configured === null) {
    return { ...given, igniOnDuration: MAX_RUN_MINUTES };
  }
  const requested = Number(configured);
  const minutes = Number.isFinite(requested)
    ? Math.min(
        MAX_RUN_MINUTES,
        Math.max(MIN_RUN_MINUTES, Math.round(requested)),
      )
    : MAX_RUN_MINUTES;
  if (minutes !== requested) {
    log.warn(
      `remoteStart.igniOnDuration is ${configured}, but remote ` +
        `start only runs for ${MIN_RUN_MINUTES}-${MAX_RUN_MINUTES} minutes - ` +
        `using ${minutes}. Change it in the plugin settings to silence this.`,
    );
  }
  return { ...given, igniOnDuration: minutes };
}

// bluelinky's regional clients do not take the same start options. The US
// one (not used here - see UsCommandClient) and the Canadian one read the
// names this plugin's settings use; the European one reads `temperature`,
// `unit` and `windscreenHeating`, so handed the settings as they are it sent
// no temperature at all. Both Canada and Europe also take Celsius, from a
// fixed table, where the settings say Fahrenheit.
function forRegion(
  options: VehicleStartOptions,
  region: string | undefined,
  log: Logger,
): VehicleStartOptions {
  const range = CELSIUS_RANGE[region as keyof typeof CELSIUS_RANGE];
  if (!range) {
    return options;
  }
  const celsius = toCelsius(options.airTempvalue, range, log);
  if (region === 'CA') {
    return { ...options, airTempvalue: celsius };
  }
  return {
    ...options,
    temperature: celsius,
    unit: 'C',
    defrost: isOn(options.defrost),
    windscreenHeating: isOn(options.heating1),
  } as VehicleStartOptions;
}

// The setting is documented in Fahrenheit, but a European owner will
// reasonably have typed Celsius. No cabin setting is both, so read anything
// above the Celsius range as Fahrenheit.
function toCelsius(
  value: unknown,
  range: { min: number; max: number },
  log: Logger,
): number {
  const given = Number(value);
  if (value === undefined || value === null || !Number.isFinite(given)) {
    return Math.min(range.max, Math.max(range.min, DEFAULT_CELSIUS));
  }
  // Fahrenheit only from where it maps into the range: 31 where the limit
  // is 30 is a Celsius value slightly too high, not a freezing Fahrenheit
  // one.
  const isFahrenheit = given >= (range.min * 9) / 5 + 32;
  const celsius = isFahrenheit ? ((given - 32) * 5) / 9 : given;
  const snapped = Math.min(
    range.max,
    Math.max(range.min, Math.round(celsius * 2) / 2),
  );
  if (snapped !== given) {
    log.info(
      `Remote start temperature ${given} sent as ${snapped}\u00b0C - this ` +
        `region takes ${range.min}-${range.max}\u00b0C in half degrees`,
    );
  }
  return snapped;
}

function isOn(value: boolean | string | undefined): boolean {
  return value === true || value === 'true';
}
