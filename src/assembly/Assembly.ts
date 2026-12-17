import { combine, DISCARDED, timeStampNow, TimeStamp } from '@flashcatcloud/browser-core';
import type { RecursivePartial } from '../tools/coreCompat';
import { EventFormat, EventKind, EventManager, EventSource, EventTrack, type RawEvent, ServerEvent } from '../event';
import type { RawRumEvent, ServerRumEvent } from '../event';
import type { FormatHooks } from './hooks';
import { resolveEventUser, type User } from '../domain/UserContext';
import { RumEvent } from '../domain/rum';
import type { BeforeSendProcessor } from '../domain/BeforeSendProcessor';
import { TelemetryEvent } from '../domain/telemetry';

/**
 * Transforms RawEvents into ServerEvents by enriching them with contextual
 * attributes (session, application, view, etc.) via format hooks.
 *
 * Handles two sources differently:
 * - **Main-process events**: fully assembled by combining raw data with all
 *   registered hook results (commonContext, session, view).
 * - **Renderer events**: arrive pre-assembled by `@flashcatcloud/browser-rum` in
 *   the renderer process. Only `session.id`, `application.id` and the session's
 *   sampling attributes are overridden from the main process; the renderer's own
 *   view, source, service, and other attributes are preserved.
 */
export class Assembly {
  constructor(
    private eventManager: EventManager,
    private hooks: FormatHooks,
    /**
     * Identity in force at an event's start time — see `UserContext`. Defaults to "never anyone",
     * so a caller that does not wire it up leaves renderer events exactly as they arrived.
     */
    private getUser: (startTime: TimeStamp) => User | undefined = () => undefined,
    private readonly beforeSend?: BeforeSendProcessor
  ) {
    this.eventManager.registerHandler<RawEvent>({
      canHandle: (event) => event.kind === EventKind.RAW,
      handle: (event, notify) => {
        const result = this.assembleToServerEvent(event);
        if (result !== DISCARDED) {
          notify(result);
        }
      },
    });
  }

  /** Route to the appropriate assembly strategy based on event source. */
  private assembleToServerEvent(event: RawEvent): ServerEvent | DISCARDED {
    if (event.format === EventFormat.RUM && event.source === EventSource.RENDERER) {
      return this.assembleRendererRumEvent(event);
    }

    return this.assembleMainProcessEvent(event);
  }

  /**
   * Renderer RUM events arrive already assembled by `@flashcatcloud/browser-rum`.
   * Only `session.id`, `application.id` and the session's sampling attributes
   * (`session.sampled_for_error`, `_dd.configuration.session_sample_rate` and
   * `_dd.configuration.rc_version`) are overridden from the main process hooks, preserving the
   * renderer's own view, source, and other attributes.
   */
  private assembleRendererRumEvent(event: RawRumEvent): ServerEvent | DISCARDED {
    const hookResult = this.hooks.triggerRum({
      eventType: event.data.type,
      startTime: event.data.date as TimeStamp,
    });

    if (hookResult === DISCARDED) {
      return DISCARDED;
    }

    const { session, application, view, _dd } = hookResult ?? {};
    const mainProcessAttributes = {
      // The main process draws the session, so the sampling it reports is the main process's too.
      session: { id: session?.id, sampled_for_error: session?.sampled_for_error },
      application: { id: application?.id },
      container: { view: { id: view?.id }, source: 'electron' },
      _dd: { configuration: { session_sample_rate: _dd?.configuration?.session_sample_rate } },
    };

    // Note `usr` is not in `mainProcessAttributes`: the anonymous id must not be stamped here (the
    // renderer reads the same id off the bridge itself), and the identity needs replacing rather
    // than merging — see below.
    const data = combine(event.data, mainProcessAttributes) as RumEvent;
    // Assigned rather than merged: `combine` keeps the renderer's value where the main process has
    // none, and the marker is the main process's to set or clear.
    data.session.sampled_for_error = session?.sampled_for_error;
    // Same for the remote configuration version: the main process draws the session, so a version
    // the renderer's own SDK reported — it reads no configuration under the bridge, but it could —
    // must not survive next to the main process's draw.
    const configuration = data._dd.configuration as { rc_version?: unknown } | undefined;
    if (configuration) {
      configuration.rc_version = _dd?.configuration?.rc_version;
    }

    return {
      kind: EventKind.SERVER,
      track: EventTrack.RUM,
      source: EventSource.RENDERER,
      // override some renderer event attributes by main process attributes
      data: this.applyUserIdentity(data),
    };
  }

  /**
   * Replace a bridged event's identity with the main process's, when one is set.
   *
   * **Replacement, not a merge.** `combine` merges per key and skips `undefined`, so merging a
   * main-process `{ id, name }` over a renderer's `{ id, name, email }` would emit the main
   * process's id and name next to the previous user's email — an identity that belongs to nobody,
   * and worse than either source alone.
   *
   * **The main process wins.** It is the one place that knows who is logged in, which is why it
   * already overrides `session.id` and `application.id` on the way through. The deciding reason is
   * `clearUser()`: if a stale renderer-side identity could survive it, logging out would leave the
   * user's name and email attached to everything the window kept reporting. A logout has to be
   * enforceable from one place.
   *
   * `usr.anonymous_id` is carried over untouched — it is device-scoped, the renderer took it from
   * this same bridge, and it has to stay put across a login and a logout.
   *
   * When no user is set, nothing is touched, so an application that only ever calls
   * `flashcatRum.setUser()` in its renderers keeps the behaviour it had before this existed.
   */
  private applyUserIdentity(data: RumEvent): RumEvent {
    const user = resolveEventUser(this.getUser, data.type, data.date as TimeStamp);
    if (!user) {
      return data;
    }

    const anonymousId = data.usr?.anonymous_id;
    const usr = anonymousId === undefined ? { ...user } : { ...user, anonymous_id: anonymousId };

    return { ...data, usr } as RumEvent;
  }

  /** Assemble without publishing so a recovered crash can be filtered before releasing its session. */
  readonly assembleMainRumEvent = (event: RawRumEvent): ServerRumEvent | DISCARDED => {
    const hookResult = this.hooks.triggerRum({
      eventType: event.data.type,
      startTime: event.startTime ?? timeStampNow(),
      userContextTime: event.userContextTime,
      viewId: (event.data as { view?: { id?: string } }).view?.id,
      session: event.session,
    });
    if (hookResult === DISCARDED) return DISCARDED;

    const data = assembleData<RumEvent>(event.data, hookResult);
    // Filter before notifying view counters and the sessionOnError buffer.
    const processed = this.beforeSend ? this.beforeSend.process(data) : data;
    if (processed === DISCARDED) return DISCARDED;
    return { kind: EventKind.SERVER, track: EventTrack.RUM, source: EventSource.MAIN, data: processed };
  };

  private assembleMainProcessEvent(event: RawEvent): ServerEvent | DISCARDED {
    if (event.format === EventFormat.RUM) {
      return this.assembleMainRumEvent(event);
    }

    if (event.format === EventFormat.TELEMETRY) {
      const hookResult = this.hooks.triggerTelemetry({ startTime: event.startTime ?? timeStampNow() });
      if (hookResult !== DISCARDED) {
        return {
          kind: EventKind.SERVER,
          track: EventTrack.RUM,
          data: assembleData<TelemetryEvent>(event.data, hookResult),
        };
      }
    }

    return DISCARDED;
  }
}

function assembleData<T>(rawData: unknown, hookResult: RecursivePartial<T> | undefined): T {
  return (hookResult ? combine(hookResult, rawData) : rawData) as T;
}
