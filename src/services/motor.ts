import { HyundaiService, clampPercent } from './base';
import { VehicleStatus } from 'bluelinky/dist/interfaces/common.interfaces';

export class Motor extends HyundaiService {
  private maxRange?: number;
  private currentRange?: number;
  private batteryChargeHV?: number;
  private chargingState: number = 2; //default to NOT_CHARGEABLE
  private charging = false;
  // Set once the vehicle has reported a charging flag at all.
  private chargeable = false;
  private hasStatus = false;
  name = 'Motor';
  serviceType = 'Battery';
  lowBatteryThreshold = 25;

  initService(): void {
    this.maxRange = this.startingMaxRange;

    const { BatteryLevel, ChargingState, StatusLowBattery } =
      this.Characteristic;
    // A service HomeKit has never seen starts every number at 0, which is
    // "0%" and "not charging". Give a brand new one neutral values instead,
    // to stand until the first status.
    if (!this.accessory.getService(this.name)) {
      this.service.updateCharacteristic(BatteryLevel, 100);
      this.service.updateCharacteristic(ChargingState, this.chargingState);
    }
    // Until a status arrives there is nothing to compute these from, so
    // answer with what HomeKit already had - see cachedValue.
    this.service
      ?.getCharacteristic(BatteryLevel)
      .on('get', cb =>
        cb(
          null,
          this.hasStatus ? this.rangePct : this.cachedValue(BatteryLevel, 100),
        ),
      );
    this.service
      ?.getCharacteristic(ChargingState)
      .on('get', cb =>
        cb(
          null,
          this.hasStatus
            ? this.chargingState
            : this.cachedValue(ChargingState, this.chargingState),
        ),
      );
    this.service
      ?.getCharacteristic(StatusLowBattery)
      .on('get', cb =>
        cb(
          null,
          this.hasStatus
            ? this.statusLowBattery
            : this.cachedValue(
                StatusLowBattery,
                StatusLowBattery.BATTERY_LEVEL_NORMAL,
              ),
        ),
      );
  }
  setCurrentState(status: VehicleStatus): void {
    const engine: Partial<VehicleStatus['engine']> = status.engine ?? {};
    this.hasStatus = true;
    // Normalise before comparing. Vehicles that never report charging send
    // undefined, which never equals the stored false, so this logged a
    // "change" on every single poll.
    const charging = engine.charging ?? false;
    if (charging !== this.charging) {
      this.charging = charging;
      this.log.info(`new charging state ${this.charging}`);
    }
    // Worked out on every status, not only when the flag changes. Starting
    // from "not chargeable" and "not charging", an EV that was not charging
    // at startup never changed, so it stayed "not chargeable" until its
    // first charge. Remembered, so one status missing the flag does not
    // turn an EV back into a petrol car.
    if (typeof engine.charging === 'boolean') {
      this.chargeable = true;
    }
    this.chargingState = !this.chargeable ? 2 : this.charging ? 1 : 0;

    if (engine.range !== this.currentRange) {
      this.currentRange = engine.range;
      this.log.info(`new range ${this.currentRange}`);
    }
    // Only learn from a real reading. Without the guard, a vehicle that
    // reports no range (with no maxRange configured) "learned" undefined and
    // logged it on every poll - and an empty tank is not a maximum.
    if (
      typeof this.currentRange === 'number' &&
      this.currentRange > 0 &&
      (!this.maxRange || this.currentRange > this.maxRange)
    ) {
      this.maxRange = this.currentRange;
      this.log.info(`maxRange is ${this.maxRange}`);
      this.rememberMaxRange(this.maxRange);
    }
    if (this.batteryChargeHV !== engine.batteryChargeHV) {
      this.batteryChargeHV = engine.batteryChargeHV;
      this.log.info(`new battery charge is ${this.batteryChargeHV}`);
    }
    // Push every characteristic that can change, not just the low-battery
    // flag. Level and charging state were only ever recomputed on an explicit
    // read, so HomeKit kept showing whatever it last happened to fetch.
    this.service?.updateCharacteristic(
      this.Characteristic.BatteryLevel,
      this.rangePct,
    );
    this.service?.updateCharacteristic(
      this.Characteristic.ChargingState,
      this.chargingState,
    );
    this.service?.updateCharacteristic(
      this.Characteristic.StatusLowBattery,
      this.statusLowBattery,
    );
  }

  get rangePct(): number {
    return clampPercent(this.rawRangePct);
  }

  private get rawRangePct(): number {
    // Note the truthiness check on batteryChargeHV is deliberate: hybrids
    // report 0 here and want the range-based estimate instead.
    if (this.batteryChargeHV) {
      return this.batteryChargeHV;
    } else if (this.currentRange === 0) {
      // An empty tank is empty whether or not a maximum is known. Checked
      // after it, this read as 100% with no maxRange configured.
      return 0;
    } else if (!this.maxRange) {
      return 100;
    } else if (!this.currentRange) {
      return 0;
    } else {
      return (this.currentRange / this.maxRange) * 100;
    }
  }
  get statusLowBattery(): number {
    const { StatusLowBattery } = this.Characteristic;
    if (this.rangePct < this.lowBatteryThreshold) {
      return StatusLowBattery.BATTERY_LEVEL_LOW;
    } else {
      return StatusLowBattery.BATTERY_LEVEL_NORMAL;
    }
  }
}
