import {
  COMMAND_TIMEOUT_MS,
  HyundaiService,
  US_COMMAND_TIMEOUT_MS,
  once,
} from './base';
import { describeError, withTimeout } from '../util';
import { VehicleStatus } from 'bluelinky/dist/interfaces/common.interfaces';

export class Lock extends HyundaiService {
  private _shouldLock?: boolean;
  private isLocked?: boolean;
  private resetTimer?: NodeJS.Timeout;
  private commandInFlight = false;
  private commandFinishedAt = 0;
  name = 'Doors';
  serviceType = 'LockMechanism';

  initService(): void {
    const { LockCurrentState, LockTargetState } = this.Characteristic;

    this.service
      ?.getCharacteristic(LockCurrentState)
      .on('get', cb => cb(null, this.lockCurrentState));

    this.service
      ?.getCharacteristic(LockTargetState)
      .on('get', cb => cb(null, this.lockTargetState))
      .on('set', (value, cb) => {
        // Do exactly what HomeKit asked for. This used to ignore the
        // requested value and toggle the current state instead, so asking a
        // locked car to lock computed the opposite and unlocked it. It went
        // unnoticed while commands were not reaching vehicles at all.
        const shouldLock = value === LockTargetState.SECURED;

        // Hyundai only tracks one outstanding remote request per vehicle, so
        // a second command while one is in flight would just be refused.
        if (this.commandInFlight) {
          this.log.info(
            `Ignoring ${shouldLock ? 'lock' : 'unlock'} - a command is ` +
              'already in progress for this vehicle',
          );
          cb(null);
          // HomeKit records an acknowledged write as the new target, so the
          // tile would otherwise show the ignored request until the command
          // in flight finished and its reset fired - up to three minutes.
          // Put back what is actually being done, once HomeKit has committed
          // the write (it does so inside cb, so the next turn is after it).
          setImmediate(() =>
            this.service?.updateCharacteristic(
              LockTargetState,
              this.lockTargetState,
            ),
          );
          return;
        }

        this.shouldLock = shouldLock;
        this.send(shouldLock, cb);
      });
  }
  setCurrentState(status: VehicleStatus, readStartedAt: number): void {
    const locked = status.chassis?.locked;
    // A status with no lock reading says nothing about the doors. Taking it
    // as one logged "Vehicle is Unlocked", told HomeKit the state was
    // unknown and settled the target to unlocked. Keep the last real one.
    if (typeof locked === 'boolean' && locked !== this.isLocked) {
      this.isLocked = locked;
      this.log.info(`Vehicle is ${this.isLocked ? 'Locked' : 'Unlocked'}`);
      this.service?.updateCharacteristic(
        this.Characteristic.LockCurrentState,
        this.lockCurrentState,
      );
    }

    // Leave the target alone until the command resolves, otherwise a routine
    // status poll landing mid-command settles it back to the old state and
    // the lock appears to snap back before the car has acted.
    if (this.commandInFlight) {
      return;
    }
    // Likewise a read that began before the command finished: it can carry
    // the state from before the car acted, and the read made after the
    // command is already queued behind it. The reset timer still settles if
    // that one never arrives.
    if (readStartedAt < this.commandFinishedAt) {
      return;
    }
    this.settle();
  }

  // Settle the target state onto whatever the vehicle actually reports.
  // HomeKit renders a lock whose target disagrees with its current state as
  // permanently "Locking..."/"Unlocking..." with a spinner, so a command the
  // vehicle never carried out would otherwise spin forever.
  private settle(): void {
    if (this._shouldLock !== undefined && this._shouldLock !== this.isLocked) {
      this.log.debug(
        `Vehicle reports ${this.isLocked ? 'locked' : 'unlocked'} but ` +
          `${this._shouldLock ? 'lock' : 'unlock'} was requested - ` +
          'reverting the target state HomeKit shows',
      );
    }
    this._shouldLock = undefined;
    this.service?.updateCharacteristic(
      this.Characteristic.LockTargetState,
      this.lockTargetState,
    );
  }

  private send(shouldLock: boolean, cb): void {
    const label = shouldLock ? 'Lock' : 'Unlock';
    this.log.info(`${shouldLock ? 'Locking' : 'Unlocking'} Vehicle`);
    const respond = once(cb);
    this.commandInFlight = true;

    const us = this.usCommandClient;
    const command = us
      ? withTimeout(
          shouldLock
            ? us.lock(() => respond(null))
            : us.unlock(() => respond(null)),
          US_COMMAND_TIMEOUT_MS,
          label,
        ).then(() => false)
      : withTimeout(
          shouldLock ? this.vehicle.lock() : this.vehicle.unlock(),
          COMMAND_TIMEOUT_MS,
          label,
        ).then(response => {
          this.log.info(`${label} Response`, response);
          respond(null);
          return true;
        });

    command
      // The read that shows what the car did. In the US this reads Hyundai's
      // cache: the command is only reported complete once the vehicle has
      // answered, which is also when it reports its new state. Elsewhere
      // bluelinky returns as soon as the request is accepted, so ask the
      // vehicle.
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
        // Nothing was sent, so stop showing it as under way. Left for the
        // reset timer, the tile kept spinning for a minute after the
        // command had already failed.
        this.settle();
      });
  }

  get lockCurrentState(): number {
    const { LockCurrentState } = this.Characteristic;

    if (this.isLocked) {
      return LockCurrentState.SECURED;
    } else if (this.isLocked === false) {
      return LockCurrentState.UNSECURED;
    } else {
      return LockCurrentState.UNKNOWN;
    }
  }
  get lockTargetState(): number {
    const { LockTargetState } = this.Characteristic;

    const shouldLock = this._shouldLock ?? this.isLocked;
    // No request pending and no reading yet: keep what HomeKit already has.
    if (shouldLock === undefined) {
      return this.cachedValue(LockTargetState, LockTargetState.UNSECURED);
    }
    return shouldLock ? LockTargetState.SECURED : LockTargetState.UNSECURED;
  }
  set shouldLock(value: boolean) {
    this._shouldLock = value;
    this.scheduleReset();
  }

  private commandFinished(): void {
    this.commandInFlight = false;
    this.commandFinishedAt = Date.now();
    // Start the reset over from here, so there is always one after the
    // command - the one armed when it was sent may have come and gone while
    // it was still in flight.
    this.scheduleReset();
  }

  // Check on status & reset after 1 minute. This has to be a timeout, not
  // an interval - an interval here is never cleared, so every lock/unlock
  // leaks another timer that polls Hyundai's API once a minute for as long
  // as Homebridge runs (the intended refresh rate is once an hour).
  private scheduleReset(): void {
    if (this.resetTimer) {
      clearTimeout(this.resetTimer);
    }
    this.resetTimer = setTimeout(() => {
      this.resetTimer = undefined;
      // Commands routinely take longer than this to resolve. Clearing the
      // requested state underneath one made the lock read back as its old
      // state while the command was still running. commandFinished() re-arms
      // this once it resolves.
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
      // As a post-command read, so it is not dropped while polling is
      // backing off. When the read right after the command failed, this was
      // the one meant to correct the state settled just above, and the
      // failure's own backoff always swallowed it.
      this.va.fetchStatus(false, true);
    }, 1000 * 60);
    this.resetTimer.unref?.();
  }
}
