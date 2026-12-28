import type { ApplicationStoredEvent } from "@t3tools/contracts/applicationEvent";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as CoordinationStore from "./CoordinationStore.ts";

const isProjectDeletion = (event: ApplicationStoredEvent) =>
  !("event" in event) && event.type === "project.deleted";

/**
 * Drops a project's coordination data when the project is deleted. Listening to the event log
 * instead of hooking into `ProjectService` keeps the upstream code untouched (ADR-001).
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* CoordinationStore.CoordinationStore;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    // Read the cursor before the sweep, so a deletion in between is replayed.
    const afterSequence = yield* events.latestApplicationSequence;
    yield* store.removeDeletedProjects;
    yield* events
      .streamProjectedApplicationEvents({
        afterSequence,
        project: (event) => event,
        filter: isProjectDeletion,
      })
      .pipe(
        Stream.runForEach((event) =>
          "event" in event
            ? Effect.void
            : store.removeProject(event.aggregateId).pipe(
                // The next start sweeps what is left.
                Effect.catch((cause) =>
                  Effect.logWarning("failed to remove coordination data", { cause }),
                ),
              ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("coordination project cleanup stopped", { cause }),
        ),
        Effect.forkScoped,
      );
  }),
);
