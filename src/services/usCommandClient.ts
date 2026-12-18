import { Logger } from 'homebridge';
import AmericanVehicle from 'bluelinky/dist/vehicles/american.vehicle';
import {
  VehicleStartOptions,
  VehicleStatus,
} from 'bluelinky/dist/interfaces/common.interfaces';
import { describeError, withTimeout } from '../util';

// Hyundai's US backend accepts a lock/unlock/start/stop request and returns
// 200 immediately, but that only means the request was queued - not that the
// vehicle executed it. bluelinky's US vehicle methods treat that 200 as final
// success, and on newer vehicles the command is then never carried out at
// all: confirmed on a 2026 Sonata Hybrid, where a request byte-for-byte
// equivalent to bluelinky's returns 200 and the doors never move, while the
// official app works normally.
//
// The difference turned out to be the headers. bluelinky sends the token and
// PIN as 'access_token' and 'bluelinkservicepin' and omits clientSecret
// entirely, while Hyundai's own web client - and the actively maintained
// Python implementation that tracks it, HyundaiBlueLinkApiUSA.py in
// Hyundai-Kia-Connect/hyundai_kia_connect_api - sends 'accessToken',
// 'blueLinkServicePin' and 'clientSecret', with a JSON body rather than a
// form-encoded one. A PIN the backend does not recognise is consistent with
// what we saw: the request authenticates and queues, but the command itself
// is never authorised, so the vehicle ignores it.
//
// So this client mirrors that Python implementation rather than bluelinky,
// for the four commands and - since Hyundai stopped answering bluelinky's
// status headers too - for status reads.
const CLIENT_ID = 'm66129Bb-em93-SPAHYN-bZ91-am4540zp19920';
const CLIENT_SECRET = 'v558o935-6nne-423i-baa8';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/75.0.3770.142 Safari/537.36';

// Confirmation cannot be done by polling. Hyundai's backend tracks a single
// outstanding remote request per vehicle - while a command is queued, any
// other remote request is refused (the official app surfaces this as
// "a previous request is pending [HT_533]"). A forced status refresh is
// itself a remote request, so refreshing while the command is in flight just
// returns the cached, pre-command reading. Polling therefore reports "not
// confirmed" no matter what the vehicle actually did, and each poll adds
// load for nothing.
//
// So: send the command, let HomeKit go, and ask the vehicle for a genuinely
// fresh status once the command has had time to clear the queue.
const CONFIRM_DELAY_MS = 90000;

// Following a transaction is a backend query, not a vehicle wake, so it can
// be polled at a normal rate without competing with the command itself.
const TRANSACTION_POLL_MS = 5000;
const TRANSACTION_TIMEOUT_MS = 120000;

// fetch has no timeout of its own, so a request Hyundai never answers would
// wait forever - and with it the status poll or command waiting on it, which
// stops every later poll or command for that vehicle until Homebridge
// restarts. Long enough for a forced refresh, which wakes the car over
// cellular and takes up to a minute.
const REQUEST_TIMEOUT_MS = 120000;

// Token refresh and sign-in go through bluelinky, whose HTTP client has no
// timeout either. They do not wake the car, so they get far less.
const SESSION_TIMEOUT_MS = 30000;

// How long to live with bluelinky's guessed generation when Hyundai answers
// but reports none for this vehicle, before asking again.
const GENERATION_RETRY_MS = 1000 * 60 * 60;

// The parts of Hyundai's raw vehicleStatus that bluelinky's parser reads.
// Flags such as doorOpen come back as 0/1 numbers, hence the coercions in
// toVehicleStatus.
interface RawVehicleStatus {
  doorLock?: boolean;
  engine?: boolean;
  acc?: boolean;
  hoodOpen?: boolean;
  trunkOpen?: boolean;
  doorOpen?: Record<
    'frontRight' | 'frontLeft' | 'backLeft' | 'backRight',
    number | boolean
  >;
  tirePressureLamp?: Record<string, number | boolean>;
  airCtrlOn?: boolean;
  steerWheelHeat?: number | boolean;
  sideBackWindowHeat?: number | boolean;
  defrost?: boolean;
  airTemp?: { value?: number; unit?: number };
  dte?: { value?: number };
  evStatus?: {
    batteryCharge?: boolean;
    batteryStatus?: number;
    drvDistance?: {
      rangeByFuel?: { totalAvailableRange?: { value?: number } };
    }[];
  };
  battery?: { batSoc?: number };
  dateTime?: string;
}

export class CommandFailedError extends Error {}

export class UsCommandClient {
  private generation?: string;
  private generationLookup?: Promise<string>;
  private signIn?: Promise<void>;
  private generationRetryAt = 0;

  constructor(
    private readonly vehicle: AmericanVehicle,
    private readonly log: Logger,
  ) {}

  // The 'gen' header tells Hyundai which telematics generation to dispatch a
  // command to. bluelinky does not read the real value - its US controller
  // derives it as `modelYear > 2016 ? '2' : '1'`, a rule from when gen 2 was
  // current, so every recent vehicle is announced as gen 2. The backend
  // accepts the command anyway and queues it against the wrong generation,
  // where it sits PENDING forever because the vehicle never answers on that
  // path. Status reads are unaffected, which is why they always worked.
  //
  // Hyundai reports the real value as 'vehicleGeneration' in the enrollment
  // details, so use that and fall back to bluelinky's guess only if it cannot
  // be read. (bluelinky's Canadian controller does read the real value.)
  private async getGeneration(): Promise<string> {
    if (this.generation) {
      return this.generation;
    }
    if (Date.now() < this.generationRetryAt) {
      return this.vehicle.vehicleConfig.generation;
    }
    // Commands can overlap; without this each one starts its own lookup.
    if (this.generationLookup) {
      return this.generationLookup;
    }
    this.generationLookup = this.lookupGeneration().finally(() => {
      this.generationLookup = undefined;
    });
    return this.generationLookup;
  }

  private async lookupGeneration(): Promise<string> {
    const fallback = this.vehicle.vehicleConfig.generation;
    try {
      // Account-level endpoint: it takes only the authenticated headers, not
      // the per-vehicle ones, and the username goes in the path unencoded.
      // '@' is legal in a path segment, and percent-encoding it makes Hyundai
      // look up a user literally named "name%40example.com" and answer
      // "NO DATA FOUND TO PERFORM THIS OPERATION".
      const username = this.vehicle.userConfig.username ?? '';
      await this.ensureSession();

      const url =
        `${this.vehicle.controller.environment.baseUrl}` +
        `/ac/v2/enrollment/details/${username}`;
      const send = (): Promise<Response> => {
        // Rebuilt per attempt, so a retry carries the new token.
        const headers = this.getAccountHeaders();
        this.log.debug(`GET ${url}`, JSON.stringify(redactHeaders(headers)));
        return fetch(url, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      };
      let response = await send();
      // As in request(): without this, a dead session made the lookup fall
      // back to bluelinky's guess, and the command that followed signed in
      // again and was then sent with the wrong generation.
      if (response.status === 401) {
        await safeText(response);
        await this.signInAgain();
        response = await send();
      }
      const text = await safeText(response);
      // Deliberately not logging the body. This response carries the account
      // holder's address, phone number and billing account, plus the same
      // details for every other driver on the account - none of which belongs
      // in a log that gets pasted into bug reports. Log only the outcome.
      this.log.debug(
        `Enrollment details HTTP ${response.status}` +
          (response.ok ? '' : ` ${text}`),
      );
      const entries = JSON.parse(text)?.enrolledVehicleDetails ?? [];

      for (const entry of entries) {
        const details = entry?.vehicleDetails;
        if (details?.vin === this.vehicle.vehicleConfig.vin) {
          const reported = details?.vehicleGeneration;
          if (reported) {
            this.generation = String(reported);
            if (this.generation !== fallback) {
              this.log.info(
                `Vehicle reports telematics generation ${this.generation}, ` +
                  `not the ${fallback} bluelinky assumes - using ${this.generation} ` +
                  'for commands',
              );
            }
            return this.generation;
          }
        }
      }
      this.log.warn(
        'Enrollment details did not report a generation for this vehicle - ' +
          `falling back to ${fallback}`,
      );
      // Hyundai answered and simply has no generation for this vehicle.
      // Asking again on every status poll would not change that, so wait
      // before the next try. A failed request is different - see below.
      if (response.ok) {
        this.generationRetryAt = Date.now() + GENERATION_RETRY_MS;
      }
    } catch (error) {
      this.log.warn(
        `Could not read telematics generation, falling back to ${fallback}`,
        describeError(error),
      );
    }

    // Deliberately not caching the fallback. Caching it would mean one
    // transient failure - the enrollment endpoint does return the occasional
    // 502 - pins this to bluelinky's guess for the rest of the process, which
    // is exactly the state in which every command silently does nothing. Far
    // better to spend one extra request per command and keep retrying.
    return fallback;
  }

  lock(onAccepted?: () => void): Promise<void> {
    return this.executeAndConfirm(
      'Lock',
      'rcs/rdo/off',
      this.vinBody(),
      refresh => this.doorLockIs(true, refresh),
      { onAccepted, appCloudVin: true },
    );
  }

  unlock(onAccepted?: () => void): Promise<void> {
    return this.executeAndConfirm(
      'Unlock',
      'rcs/rdo/on',
      this.vinBody(),
      refresh => this.doorLockIs(false, refresh),
      { onAccepted, appCloudVin: true },
    );
  }

  start(
    options: VehicleStartOptions | undefined,
    onAccepted?: () => void,
  ): Promise<void> {
    const merged = {
      airCtrl: false,
      airTempvalue: 70,
      defrost: false,
      heating1: false,
      ...options,
    };
    // Config may leave this out even though bluelinky types it as required.
    // The longest run, as the settings UI defaults to and bluelinky uses.
    const igniOnDuration = merged.igniOnDuration ?? 10;
    const body = {
      Ims: 0,
      airCtrl: +merged.airCtrl,
      airTemp: { unit: 1, value: merged.airTempvalue },
      defrost: merged.defrost,
      heating1: +merged.heating1,
      igniOnDuration,
      // Sent as an object rather than bluelinky's null - this mirrors the
      // shape the working Python implementation sends.
      seatHeaterVentInfo: {
        drvSeatHeatState: 0,
        astSeatHeatState: 0,
        rlSeatHeatState: 0,
        rrSeatHeatState: 0,
      },
      username: this.vehicle.userConfig.username,
      vin: this.vehicle.vehicleConfig.vin,
    };
    return this.executeAndConfirm(
      'Start',
      'rcs/rsc/start',
      body,
      refresh => this.engineIs(true, refresh),
      { onAccepted },
    );
  }

  stop(onAccepted?: () => void): Promise<void> {
    return this.executeAndConfirm(
      'Stop',
      'rcs/rsc/stop',
      undefined,
      refresh => this.engineIs(false, refresh),
      { onAccepted },
    );
  }

  private vinBody(): Record<string, unknown> {
    return {
      userName: this.vehicle.userConfig.username,
      vin: this.vehicle.vehicleConfig.vin,
    };
  }

  private async executeAndConfirm(
    label: string,
    path: string,
    body: Record<string, unknown> | undefined,
    isConfirmed: (refresh: boolean) => Promise<boolean>,
    options: {
      onAccepted?: () => void;
      appCloudVin?: boolean;
      extraHeaders?: Record<string, string>;
    } = {},
  ): Promise<void> {
    const extraHeaders = { ...options.extraHeaders };
    if (options.appCloudVin) {
      extraHeaders['APPCLOUD-VIN'] = this.vehicle.vehicleConfig.vin;
    }

    extraHeaders['REFRESH'] = 'false';

    // Resolved once per command, and reused for every check that follows.
    // A failed lookup is deliberately not cached (see lookupGeneration), so
    // resolving per request meant that while the enrollment endpoint was
    // failing, each of the up to two dozen transaction checks repeated the
    // lookup and logged another warning. Each new command still looks it up
    // afresh, which is what keeps a transient failure from sticking.
    const generation = await this.getGeneration();

    const response = await this.request(
      'POST',
      path,
      body,
      extraHeaders,
      generation,
    );
    const responseText = await safeText(response);

    if (!response.ok) {
      this.log.error(
        `${label} request rejected with status ${response.status}`,
        responseText,
      );
      throw new CommandFailedError(
        `${label} request rejected with status ${response.status}`,
      );
    }
    this.log.debug(
      `${label} accepted, response ${response.status}`,
      responseText,
      JSON.stringify(Object.fromEntries(response.headers.entries())),
    );

    // Tell HomeKit the command went through as soon as Hyundai accepts it.
    // HomeKit gives a characteristic handler roughly ten seconds before it
    // gives up and shows "No Response", but the vehicle routinely takes far
    // longer than that to actually carry a command out - so holding the
    // callback until confirmation guaranteed "No Response" no matter what
    // the car did. Verification continues in the background and corrects the
    // reported state once the vehicle really reports in.
    options.onAccepted?.();

    // Hyundai returns a transaction id for the queued command and will report
    // what became of it, which is the only direct answer to "did the vehicle
    // actually do this". Fall back to reading vehicle state if the response
    // carried no transaction id.
    const transactionId = extractTransactionId(response);
    if (transactionId) {
      this.log.debug(`${label} transaction id: ${transactionId}`);
      await this.followTransaction(label, transactionId, generation);
      return;
    }

    this.log.warn(
      `${label} response carried no transaction id, so Hyundai cannot be ` +
        'asked what became of it - falling back to reading vehicle state',
    );
    await this.verifyAfterSettling(label, isConfirmed);
  }

  // Asks Hyundai what happened to a queued command. This is the same
  // rmt/getRunningStatus endpoint the maintained Python implementation polls;
  // bluelinky has no equivalent. Unlike a forced status refresh, it queries
  // the backend about the transaction rather than waking the vehicle, so it
  // is not refused while the command is still pending.
  private async followTransaction(
    label: string,
    transactionId: string,
    generation: string,
  ): Promise<void> {
    const deadline = Date.now() + TRANSACTION_TIMEOUT_MS;
    let attempt = 0;

    while (Date.now() < deadline) {
      attempt += 1;
      await sleep(TRANSACTION_POLL_MS);

      // The command has already been accepted by the time this runs, so a
      // failed check is a question that went unanswered, not a failed
      // command. Letting it throw reported an accepted lock as "Lock Fail"
      // and skipped the status read that would have shown what the car did.
      let response: Response;
      try {
        response = await this.request(
          'GET',
          'rmt/getRunningStatus',
          undefined,
          {
            tid: transactionId,
            login_id: this.vehicle.userConfig.username ?? '',
            service_type: 'REMOTE_POLL',
            REFRESH: 'false',
          },
          generation,
        );
      } catch (error) {
        this.log.debug(
          `${label} transaction check ${attempt} could not reach Hyundai, ` +
            'will try again',
          describeError(error),
        );
        continue;
      }
      const text = await safeText(response);
      this.log.debug(
        `${label} transaction check ${attempt}: HTTP ${response.status}`,
        text,
      );

      let status: string | undefined;
      try {
        status = JSON.parse(text)?.status;
      } catch {
        // Body was not JSON - already logged above, keep waiting.
      }

      if (status === 'SUCCESS') {
        this.log.info(`${label} confirmed complete by vehicle`);
        return;
      }
      if (status === 'ERROR') {
        this.log.error(
          `${label} was rejected by the vehicle or the backend`,
          text,
        );
        return;
      }
    }

    this.log.warn(
      `${label} still pending after ${Math.round(
        TRANSACTION_TIMEOUT_MS / 1000,
      )}s ` + '- the vehicle has not acknowledged it',
    );
  }

  private async verifyAfterSettling(
    label: string,
    isConfirmed: (refresh: boolean) => Promise<boolean>,
  ): Promise<void> {
    await sleep(CONFIRM_DELAY_MS);

    const confirmed = await isConfirmed(true);
    if (confirmed) {
      this.log.info(`${label} confirmed complete by vehicle`);
    } else {
      this.log.warn(
        `${label} not reflected in vehicle status - it may still be in ` +
          'progress, or the vehicle may not have carried it out',
      );
    }
  }

  private async doorLockIs(
    locked: boolean,
    refresh: boolean,
  ): Promise<boolean> {
    const status = await this.fetchVehicleStatus(refresh);
    return status?.doorLock === locked;
  }

  private async engineIs(on: boolean, refresh: boolean): Promise<boolean> {
    const status = await this.fetchVehicleStatus(refresh);
    return status !== undefined && !!status.engine === on;
  }

  // Vehicle status, in the same shape bluelinky's own status() produces.
  //
  // Status reads used to go through bluelinky, which sends its own header set
  // - 'access_token' rather than 'accessToken', no clientSecret, and the
  // telematics generation it guesses (2) rather than the vehicle's (3 here).
  // Hyundai began answering those reads with an empty body, which bluelinky
  // then failed to parse ("Unexpected end of JSON input") on every poll, while
  // commands sent with the headers below kept working. The empty body was
  // all there was to see, because bluelinky discards the HTTP status. Reads
  // now use the same headers as commands, and a failure reports its status.
  async status(refresh: boolean): Promise<VehicleStatus> {
    return toVehicleStatus(await this.readVehicleStatus(refresh));
  }

  private async readVehicleStatus(refresh: boolean): Promise<RawVehicleStatus> {
    const response = await this.request(
      'GET',
      'rcs/rvs/vehicleStatus',
      undefined,
      { REFRESH: refresh ? 'true' : 'false' },
    );
    const text = await safeText(response);
    if (!response.ok || !text) {
      throw new Error(
        `Vehicle status HTTP ${response.status}` +
          (text ? `: ${text.slice(0, 200)}` : ' with an empty body'),
      );
    }
    let status: RawVehicleStatus | undefined;
    try {
      status = JSON.parse(text)?.vehicleStatus;
    } catch {
      throw new Error(`Vehicle status was not JSON: ${text.slice(0, 200)}`);
    }
    if (!status) {
      throw new Error(`Vehicle status response had no vehicleStatus`);
    }
    return status;
  }

  private async fetchVehicleStatus(
    refresh: boolean,
  ): Promise<RawVehicleStatus | undefined> {
    try {
      return await this.readVehicleStatus(refresh);
    } catch (error) {
      this.log.warn('Failed to read vehicle status', describeError(error));
      return undefined;
    }
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    body: Record<string, unknown> | undefined,
    extraHeaders?: Record<string, string>,
    // Passed by a command and its transaction checks, which resolve the
    // generation once between them. Anything else looks it up per request.
    knownGeneration?: string,
  ): Promise<Response> {
    await this.ensureSession();

    const generation = knownGeneration ?? (await this.getGeneration());
    const url = `${this.vehicle.controller.environment.baseUrl}/ac/v2/${path}`;
    const send = (): Promise<Response> => {
      // Rebuilt per attempt, so a retry carries the new token.
      const headers = { ...this.getHeaders(generation), ...extraHeaders };
      this.log.debug(
        `${method} ${url}`,
        JSON.stringify(redactHeaders(headers)),
        body ? JSON.stringify(body) : '',
      );
      return fetch(url, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    };

    const response = await send();
    // A token can stop working before the expiry bluelinky tracks - Hyundai
    // ends sessions server side - and bluelinky only refreshes by the clock,
    // so every request would keep failing until Homebridge restarted. Sign
    // in again once and retry.
    if (response.status !== 401) {
      return response;
    }
    await safeText(response);
    this.log.warn('Hyundai rejected the session token, signing in again');
    await this.signInAgain();
    return send();
  }

  // bluelinky refreshes the US token shortly before it expires, but if that
  // refresh is refused - an expired or revoked refresh token - it throws, and
  // keeps throwing on every later call, because the stale refresh token is
  // never replaced. Status polls then backed off to hourly failures and every
  // command failed, for as long as Homebridge ran. A fresh sign-in replaces
  // both tokens.
  private async ensureSession(): Promise<void> {
    try {
      await withTimeout(
        this.vehicle.controller.refreshAccessToken(),
        SESSION_TIMEOUT_MS,
        'Token refresh',
      );
    } catch (error) {
      this.log.warn('Could not refresh the Hyundai session, signing in again');
      this.log.debug('Token refresh error', describeError(error));
      await this.signInAgain();
    }
  }

  // Shared, so overlapping requests that all find the session dead sign in
  // once rather than once each.
  private signInAgain(): Promise<void> {
    if (!this.signIn) {
      this.signIn = withTimeout(
        this.vehicle.controller.login(),
        SESSION_TIMEOUT_MS,
        'Sign-in',
      )
        .then(result => {
          // bluelinky reports some refusals as a return value, not a throw.
          if (result === 'login bad') {
            throw new Error('Hyundai refused the sign-in');
          }
        })
        // Rethrown as text only: bluelinky's sign-in error carries the
        // request it made, password included, and callers log what they
        // catch.
        .catch(error => {
          throw new Error(`Sign-in failed: ${describeError(error)}`);
        })
        .finally(() => {
          this.signIn = undefined;
        });
    }
    return this.signIn;
  }

  private getHeaders(generation: string): Record<string, string> {
    const { vehicleConfig } = this.vehicle;
    return {
      ...this.getAccountHeaders(),
      registrationId: vehicleConfig.regId,
      gen: generation,
      vin: vehicleConfig.vin,
    };
  }

  private getAccountHeaders(): Record<string, string> {
    const { controller, vehicleConfig, userConfig } = this.vehicle;
    const origin = `https://${controller.environment.host}`;

    // Deliberately no 'Host' header: undici sets it from the URL and
    // rejects attempts to override it. Everything else mirrors the header
    // set the working Python implementation sends.
    return {
      'content-type': 'application/json;charset=UTF-8',
      accept: 'application/json, text/plain, */*',
      'accept-language': 'en-US,en;q=0.9',
      'user-agent': USER_AGENT,
      origin: origin,
      referer: `${origin}/login`,
      from: 'SPA',
      to: 'ISS',
      language: '0',
      offset: `${localUtcOffsetHours()}`,
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
      // No lowercase 'refresh' default here. HTTP header names are case
      // insensitive, so pairing it with the 'REFRESH' the status call adds
      // makes fetch collapse the two into "false, true" and the refresh is
      // silently lost. Callers set REFRESH explicitly instead.
      encryptFlag: 'false',
      brandIndicator: vehicleConfig.brandIndicator,
      client_id: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      username: userConfig.username ?? '',
      accessToken: controller.session.accessToken ?? '',
      blueLinkServicePin: userConfig.pin ?? '',
    };
  }
}

// Hyundai expects the caller's UTC offset in whole hours. bluelinky hardcodes
// -5, which is wrong for half the year and for anyone outside US Eastern.
function localUtcOffsetHours(): number {
  return -Math.round(new Date().getTimezoneOffset() / 60);
}

// Mirrors bluelinky's US status() parser field for field, so the services see
// exactly what they saw before status reads moved here.
function toVehicleStatus(raw: RawVehicleStatus): VehicleStatus {
  const lamp = raw.tirePressureLamp;
  return {
    chassis: {
      hoodOpen: raw.hoodOpen as boolean,
      trunkOpen: raw.trunkOpen as boolean,
      locked: raw.doorLock as boolean,
      openDoors: {
        frontRight: !!raw.doorOpen?.frontRight,
        frontLeft: !!raw.doorOpen?.frontLeft,
        backLeft: !!raw.doorOpen?.backLeft,
        backRight: !!raw.doorOpen?.backRight,
      },
      tirePressureWarningLamp: {
        rearLeft: !!lamp?.tirePressureWarningLampRearLeft,
        frontLeft: !!lamp?.tirePressureWarningLampFrontLeft,
        frontRight: !!lamp?.tirePressureWarningLampFrontRight,
        rearRight: !!lamp?.tirePressureWarningLampRearRight,
        all: !!lamp?.tirePressureWarningLampAll,
      },
    },
    climate: {
      active: raw.airCtrlOn as boolean,
      steeringwheelHeat: !!raw.steerWheelHeat,
      sideMirrorHeat: false,
      rearWindowHeat: !!raw.sideBackWindowHeat,
      defrost: raw.defrost as boolean,
      temperatureSetpoint: raw.airTemp?.value as number,
      temperatureUnit: raw.airTemp?.unit as number,
    },
    engine: {
      ignition: raw.engine as boolean,
      accessory: raw.acc as boolean,
      // EVs report range under evStatus; everything else as distance to empty.
      // `??`, not bluelinky's `||`: an EV at 0 is at 0, not "no reading".
      range: (raw.evStatus?.drvDistance?.[0]?.rangeByFuel?.totalAvailableRange
        ?.value ?? raw.dte?.value) as number,
      charging: raw.evStatus?.batteryCharge,
      batteryCharge12v: raw.battery?.batSoc,
      batteryChargeHV: raw.evStatus?.batteryStatus,
    },
    lastupdate: raw.dateTime ? new Date(raw.dateTime) : null,
  };
}

function extractTransactionId(response: Response): string | undefined {
  for (const key of ['tmsTid', 'transactionId', 'Xid']) {
    const value = response.headers.get(key);
    if (value) {
      return value;
    }
  }
  return undefined;
}

function redactHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const redacted = { ...headers };
  for (const key of ['accessToken', 'blueLinkServicePin', 'clientSecret']) {
    if (redacted[key]) {
      redacted[key] = '***redacted***';
    }
  }
  return redacted;
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
