---------------------------- MODULE StoreLifecycle ----------------------------
(*
 * Bounded model of ONE store-path slot from src/store-lifecycle-slot.ts
 * (class Slot) plus the pass-before-detach ordering of runShutdownTeardown
 * in src/janitor-lifecycle.ts. Sync commit: 16e32bb9a60658cfec9c733af25643e4fdaa7b08.
 * Sync rule: advance that commit only after re-confirming the model and
 * probe still describe the code at the new commit (see SKILL.md).
 *
 * Variable names reuse the code's own names. One action = one synchronous
 * segment between awaits in the code (the points where another flow can run):
 *   attach          -> Slot.attach        (cancels a cancellable drain)
 *   detachLast      -> Slot.detach 1 -> 0 (#beginDrain(false))
 *   forcedRelease   -> Slot.release({force:true}) (#beginDrain(true))
 *   enterToolScope  -> Slot.withScope counted entry (foreign flow "tool")
 *   waitAtBarrier   -> Slot.withScope while #exclusiveHeld (#waitForChange)
 *   enterAfterNotify-> notified waiter re-enters (#pendingWaiters decremented)
 *   enterRebuildScope -> counted descendant under a live hold, or an ordinary
 *                      counted scope entered by the rebuild flow after the
 *                      hold ended (stale continuation, now counted normally)
 *   exitScope       -> the finally blocks of withScope (decrement + notify)
 *   finishDrain     -> Slot.#finishDrain via #settleIdle / #beginDrain fast path
 *                      (guards: inFlight = 0, !exclusiveHeld, pendingWaiters = 0,
 *                       and hooks.isOpen before hooks.close)
 *   tryRebuild      -> Slot.runRebuildExclusive acquire
 *                      (refuses while a foreign scope is in flight:
 *                       #inFlight > ownDepth, foreign = "tool" here because the
 *                       rebuild flow starts outside any counted scope)
 *   rebuildRelease  -> end of runRebuildExclusive's fn (#notifyChange wakes
 *                      the barrier waiter into the pending window)
 *   openHandle      -> Slot.awaitDrainingClose returning (no drain) then open
 *   teardown actions-> runShutdownTeardown: pass (when due) BEFORE detach
 *
 * Mutant (CONSTANT Mutant, set by scripts/run.sh --mutants): removing exactly
 * one guard. The base model (Mutant = "none") must pass every invariant;
 * each mutant must fail NoBad with the named badKind.
 *)
EXTENDS Naturals, FiniteSets

CONSTANT Mutant

Tokens == {"A", "B"}
Flows == {"tool", "rebuild"}

VARIABLES
  owners, inFlight, scopeFlows, exclusiveHeld, drain,
  pendingWaiters, waitingTool, handleOpen, closesInCycle,
  badKind, tdDue, tdStage

vars == <<owners, inFlight, scopeFlows, exclusiveHeld, drain,
          pendingWaiters, waitingTool, handleOpen, closesInCycle,
          badKind, tdDue, tdStage>>

TypeOK ==
  /\ owners \subseteq Tokens
  /\ inFlight \in 0..2
  /\ scopeFlows \subseteq Flows
  /\ inFlight = Cardinality(scopeFlows)
  /\ exclusiveHeld \in BOOLEAN
  /\ drain \in {"none", "open", "forced"}
  /\ pendingWaiters \in 0..1
  /\ waitingTool \in BOOLEAN
  /\ handleOpen \in BOOLEAN
  /\ closesInCycle \in 0..2
  /\ badKind \in {"none", "close-under-scope", "close-while-exclusive",
                 "close-over-pending-waiter", "foreign-rebuild-acquire",
                 "forced-drain-cancelled", "detach-before-pass",
                 "double-close"}
  /\ tdDue \in BOOLEAN
  /\ tdStage \in {"idle", "inPass", "readyDetach", "done"}

Init ==
  /\ owners = {}
  /\ inFlight = 0
  /\ scopeFlows = {}
  /\ exclusiveHeld = FALSE
  /\ drain = "none"
  /\ pendingWaiters = 0
  /\ waitingTool = FALSE
  /\ handleOpen = TRUE
  /\ closesInCycle = 0
  /\ badKind = "none"
  /\ tdDue \in {TRUE, FALSE}
  /\ tdStage = "idle"

Latch(kind) == IF badKind /= "none" THEN badKind ELSE kind

FinishBad ==
  IF inFlight > 0 THEN "close-under-scope"
  ELSE IF exclusiveHeld THEN "close-while-exclusive"
  ELSE IF pendingWaiters > 0 THEN "close-over-pending-waiter"
  ELSE "none"

(* ---- owners: Slot.attach / Slot.detach / Slot.release ---- *)

AttachFirst ==
  /\ owners = {}
  /\ owners' = {"A"}
  /\ IF drain = "open"
     THEN /\ drain' = "none" /\ closesInCycle' = 0  \* #cancelDrain
     ELSE IF drain = "forced" /\ Mutant = "forced-cancel"
          THEN /\ drain' = "none" /\ closesInCycle' = 0
               /\ badKind' = Latch("forced-drain-cancelled")
          ELSE /\ drain' = drain /\ closesInCycle' = closesInCycle
               /\ badKind' = badKind
  /\ UNCHANGED <<inFlight, scopeFlows, exclusiveHeld, pendingWaiters,
                 waitingTool, handleOpen, tdDue, tdStage>>
  /\ IF ~(drain = "forced" /\ Mutant = "forced-cancel") THEN badKind' = badKind ELSE TRUE

AttachSecond ==
  /\ owners = {"A"}
  /\ owners' = {"A", "B"}
  /\ UNCHANGED <<inFlight, scopeFlows, exclusiveHeld, drain, pendingWaiters,
                 waitingTool, handleOpen, closesInCycle, badKind,
                 tdDue, tdStage>>

DetachOne ==
  /\ owners = {"A", "B"}
  /\ owners' = {"A"}
  /\ UNCHANGED <<inFlight, scopeFlows, exclusiveHeld, drain, pendingWaiters,
                 waitingTool, handleOpen, closesInCycle, badKind,
                 tdDue, tdStage>>

DetachLast ==
  /\ owners = {"A"}
  /\ owners' = {}
  /\ IF drain = "none"
     THEN /\ drain' = "open" /\ closesInCycle' = 0
     ELSE /\ drain' = drain /\ closesInCycle' = closesInCycle
  /\ UNCHANGED <<inFlight, scopeFlows, exclusiveHeld, pendingWaiters,
                 waitingTool, handleOpen, badKind, tdDue, tdStage>>

ForcedRelease ==
  /\ owners' = {}
  /\ IF drain = "none"
     THEN /\ drain' = "forced" /\ closesInCycle' = 0
     ELSE /\ drain' = "forced" /\ closesInCycle' = closesInCycle
  /\ UNCHANGED <<inFlight, scopeFlows, exclusiveHeld, pendingWaiters,
                 waitingTool, handleOpen, badKind, tdDue, tdStage>>

(* ---- counted scopes: Slot.withScope ---- *)

EnterToolScope ==
  /\ ~exclusiveHeld
  /\ ~waitingTool
  /\ "tool" \notin scopeFlows
  /\ scopeFlows' = scopeFlows \cup {"tool"}
  /\ inFlight' = inFlight + 1
  /\ UNCHANGED <<owners, exclusiveHeld, drain, pendingWaiters,
                 waitingTool, handleOpen, closesInCycle, badKind,
                 tdDue, tdStage>>

WaitAtBarrier ==
  /\ exclusiveHeld
  /\ ~waitingTool
  /\ "tool" \notin scopeFlows
  /\ waitingTool' = TRUE
  /\ UNCHANGED <<owners, inFlight, scopeFlows, exclusiveHeld, drain,
                 pendingWaiters, handleOpen, closesInCycle, badKind,
                 tdDue, tdStage>>

EnterAfterNotify ==
  /\ waitingTool
  /\ pendingWaiters = 1
  /\ ~exclusiveHeld
  /\ waitingTool' = FALSE
  /\ pendingWaiters' = 0
  /\ scopeFlows' = scopeFlows \cup {"tool"}
  /\ inFlight' = inFlight + 1
  /\ UNCHANGED <<owners, exclusiveHeld, drain, handleOpen,
                 closesInCycle, badKind, tdDue, tdStage>>

EnterRebuildScope ==
  /\ "rebuild" \notin scopeFlows
  /\ scopeFlows' = scopeFlows \cup {"rebuild"}
  /\ inFlight' = inFlight + 1
  /\ UNCHANGED <<owners, exclusiveHeld, drain, pendingWaiters,
                 waitingTool, handleOpen, closesInCycle, badKind,
                 tdDue, tdStage>>

ExitToolScope ==
  /\ "tool" \in scopeFlows
  /\ scopeFlows' = scopeFlows \ {"tool"}
  /\ inFlight' = inFlight - 1
  /\ UNCHANGED <<owners, exclusiveHeld, drain, pendingWaiters,
                 waitingTool, handleOpen, closesInCycle, badKind,
                 tdDue, tdStage>>

ExitRebuildScope ==
  /\ "rebuild" \in scopeFlows
  /\ scopeFlows' = scopeFlows \ {"rebuild"}
  /\ inFlight' = inFlight - 1
  /\ UNCHANGED <<owners, exclusiveHeld, drain, pendingWaiters,
                 waitingTool, handleOpen, closesInCycle, badKind,
                 tdDue, tdStage>>

(* ---- rebuild-exclusive hold: Slot.runRebuildExclusive ---- *)

TryRebuild ==
  /\ ~exclusiveHeld
  /\ "tool" \notin scopeFlows
  /\ exclusiveHeld' = TRUE
  /\ UNCHANGED <<owners, inFlight, scopeFlows, drain, pendingWaiters,
                 waitingTool, handleOpen, closesInCycle, badKind,
                 tdDue, tdStage>>

TryRebuildForeignMutant ==
  /\ Mutant = "rebuild-foreign"
  /\ ~exclusiveHeld
  /\ "tool" \in scopeFlows
  /\ exclusiveHeld' = TRUE
  /\ badKind' = Latch("foreign-rebuild-acquire")
  /\ UNCHANGED <<owners, inFlight, scopeFlows, drain, pendingWaiters,
                 waitingTool, handleOpen, closesInCycle, tdDue, tdStage>>

RebuildRelease ==
  /\ exclusiveHeld
  /\ exclusiveHeld' = FALSE
  /\ IF waitingTool THEN pendingWaiters' = 1 ELSE pendingWaiters' = pendingWaiters
  /\ UNCHANGED <<owners, inFlight, scopeFlows, drain,
                 waitingTool, handleOpen, closesInCycle, badKind,
                 tdDue, tdStage>>

(* ---- drain finish: Slot.#finishDrain (guards in #beginDrain/#settleIdle) ---- *)

FinishDrain ==
  /\ drain /= "none"
  /\ (inFlight = 0 \/ Mutant = "close-under-scope")
  /\ (~exclusiveHeld \/ Mutant = "close-while-exclusive")
  /\ (pendingWaiters = 0 \/ Mutant = "close-over-pending")
  /\ drain' = "none"
  /\ IF handleOpen
     THEN /\ handleOpen' = FALSE
          /\ closesInCycle' = closesInCycle + 1
     ELSE /\ handleOpen' = handleOpen
          /\ closesInCycle' = closesInCycle
  /\ badKind' = Latch(FinishBad)
  /\ UNCHANGED <<owners, inFlight, scopeFlows, exclusiveHeld,
                 pendingWaiters, waitingTool, tdDue, tdStage>>

DoubleCloseMutant ==
  /\ Mutant = "double-close"
  /\ closesInCycle = 1
  /\ ~handleOpen
  /\ drain = "none"
  /\ closesInCycle' = 2
  /\ badKind' = Latch("double-close")
  /\ UNCHANGED <<owners, inFlight, scopeFlows, exclusiveHeld, drain,
                 pendingWaiters, waitingTool, handleOpen, tdDue, tdStage>>

OpenHandle ==
  /\ ~handleOpen
  /\ drain = "none"
  /\ handleOpen' = TRUE
  /\ closesInCycle' = 0
  /\ UNCHANGED <<owners, inFlight, scopeFlows, exclusiveHeld, drain,
                 pendingWaiters, waitingTool, badKind, tdDue, tdStage>>

(* ---- janitor shutdown teardown: runShutdownTeardown (pass before detach) ---- *)

StartTeardown ==
  /\ tdStage = "idle"
  /\ tdStage' = IF tdDue THEN "inPass" ELSE "readyDetach"
  /\ UNCHANGED <<owners, inFlight, scopeFlows, exclusiveHeld, drain,
                 pendingWaiters, waitingTool, handleOpen,
                 closesInCycle, badKind, tdDue>>

PassDone ==
  /\ tdStage = "inPass"
  /\ tdStage' = "readyDetach"
  /\ UNCHANGED <<owners, inFlight, scopeFlows, exclusiveHeld, drain,
                 pendingWaiters, waitingTool, handleOpen,
                 closesInCycle, badKind, tdDue>>

DetachAfterPass ==
  /\ tdStage = "readyDetach"
  /\ tdStage' = "done"
  /\ UNCHANGED <<owners, inFlight, scopeFlows, exclusiveHeld, drain,
                 pendingWaiters, waitingTool, handleOpen,
                 closesInCycle, badKind, tdDue>>

DetachBeforePassMutant ==
  /\ Mutant = "detach-before-pass"
  /\ tdDue
  /\ tdStage = "inPass"
  /\ tdStage' = "done"
  /\ badKind' = Latch("detach-before-pass")
  /\ UNCHANGED <<owners, inFlight, scopeFlows, exclusiveHeld, drain,
                 pendingWaiters, waitingTool, handleOpen,
                 closesInCycle, tdDue>>

Idle == UNCHANGED vars

Next ==
  \/ AttachFirst \/ AttachSecond \/ DetachOne \/ DetachLast \/ ForcedRelease
  \/ EnterToolScope \/ WaitAtBarrier \/ EnterAfterNotify
  \/ EnterRebuildScope \/ ExitToolScope \/ ExitRebuildScope
  \/ TryRebuild \/ TryRebuildForeignMutant \/ RebuildRelease
  \/ FinishDrain \/ DoubleCloseMutant \/ OpenHandle
  \/ StartTeardown \/ PassDone \/ DetachAfterPass \/ DetachBeforePassMutant
  \/ Idle

Spec == Init /\ [][Next]_vars

(* ---- properties (plain English in SKILL.md) ---- *)

NoBad == badKind = "none"

SingleClose == closesInCycle <= 1

CloseConsistency ==
  /\ (handleOpen => closesInCycle = 0)
  /\ (drain /= "none" => closesInCycle = 0)

=============================================================================
