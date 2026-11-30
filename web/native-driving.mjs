import { tickMs } from '../web-sim/kartsim.mjs';
import { keyReplay } from '../web-sim/recording.mjs';

// The trained policy and recordings keep their fixed-step driving contract. The
// stock TimeAttackStage presents that physics and owns the HUD, camera and audio.
export function driveNativeRace(app, race, settings, { record, policy, update, finish, fail, setVolume }) {
  const stage = app.presenter.currentRaceStage;
  const life = app.session.lifecycle;
  const originalTick = stage.updateDriving.bind(stage);
  const originalEffectiveTime = life.effectiveTime.bind(life);
  const track = app.track;
  const fixedStart = race.now;
  const replay = record && keyReplay(race, record);
  let displaySlot = race.kart.runtime.animationSlot;
  const viewPhysics = new Proxy(race.kart, {
    get(kart, key, receiver) {
      // Animation may run on a different display cadence, so its selected slot
      // must not change the transform-booster variant used by fixed-step physics.
      if (key === 'setAnimationSlot') return slot => { displaySlot = slot; };
      if (key === 'timeAttackTachometerAnimationState') return () => displaySlot;
      return Reflect.get(kart, key, receiver);
    },
  });
  const edges = [];
  if (policy) race.onEdges = (time, events) => edges.push(...events.map(event => [time, event.action, Number(event.down)]));
  const cruise = 150;
  let state = race.state();
  let started = false;
  let paused = false;
  let closed = false;
  let finishRaw;
  let lastRaw;
  let accumulated = 0;
  let remaining = 0;
  let evaluating = false;
  let action;
  let bestDistance = 0;
  let progressTime = 0;
  let outcome;
  const lapTimes = [];

  app.setAutoForwardEnabled(false);
  app.setNitroSeamlessMode('off');
  window.removeEventListener('keydown', app.onGlobalKeyDown);
  // The native result card still draws and animates through TimeAttackStage. The
  // viewer feeds it locally so watching a run does not write player records.
  stage.showTimeAttackResult = action => {
    stage.ui.result.show({ elapsedMs: action.elapsedMs, bestMs: action.bestMs, ...viewPhysics.timeAttackResultCounts() });
  };

  function gameTime(rawNow) {
    if (!started) return originalEffectiveTime(rawNow);
    return life.startAtMs + state.timeMs + (finishRaw !== undefined && outcome === 'finished'
      ? Math.max(0, rawNow - finishRaw) : 0);
  }

  function present(rawNow) {
    const route = race.track.getRouteState(race.kart);
    track.routeStates.set(viewPhysics, route);
    const now = gameTime(rawNow);
    const { timedLap, lapStartedAtMs } = life.lapTiming;
    const actions = life.tick({ rawNowMs: now, routeProgress: route.lap,
      finishThreshold: race.lapTarget, currentLap: route.lap, totalLaps: race.lapTarget });
    if (timedLap > 0 && life.lapTiming.timedLap === timedLap + 1) {
      lapTimes.push((life.lapTiming.lapStartedAtMs - lapStartedAtMs) >>> 0);
    }
    app.handleTimeAttackActions(actions.filter(action => action.kind !== 'return-to-ready'), now);
  }

  function refreshPicture(rawNow) {
    app.updateActiveRaceCamera(gameTime(rawNow));
    update(state, lapTimes);
  }

  function decide() {
    evaluating = true;
    policy.action(race, cruise).then(next => {
      if (closed) return;
      action = next;
      remaining = policy.metadata.ticksPerAction;
      evaluating = false;
    }, error => { if (!closed) fail(error); });
  }

  stage.updateDriving = rawNow => {
    if (closed) return;
    try {
      if (!started) {
        originalTick(rawNow);
        if (life.phase !== 2) return;
        started = true;
        // Native track animations and effects consume the same absolute millisecond
        // anchors as the replay physics once GO has released the kart.
        life.startAtMs = fixedStart;
        stage.action2D.scheduleStart(fixedStart - 3000);
        life.effectiveTime = gameTime;
        app.session.physics = viewPhysics;
        app.input.setEnabled(false);
        lastRaw = rawNow;
        present(rawNow);
        refreshPicture(rawNow);
        if (replay?.done(state)) {
          outcome = state.finished ? 'finished' : 'incomplete';
          finishRaw = rawNow;
          finish({ state, outcome, edges, cruise });
        }
        return;
      }
      if (finishRaw !== undefined) {
        if (outcome === 'finished' && life.phase < 4) {
          present(rawNow);
          app.updateActiveRaceCamera(gameTime(rawNow));
        }
        return;
      }
      if (paused) return;
      if (lastRaw !== undefined) accumulated += rawNow - lastRaw;
      lastRaw = rawNow;
      const previous = state;
      for (let budget = 240; budget > 0 && accumulated >= tickMs; budget -= 1) {
        if (replay) {
          state = replay.step(state);
          if (replay.done(state)) outcome = state.finished ? 'finished' : 'incomplete';
        } else {
          if (!remaining) {
            if (!evaluating) decide();
            break;
          }
          state = policy.drive(race, action, cruise);
          remaining -= 1;
          if (state.finished) outcome = 'finished';
          else if (!remaining) {
            if (state.distance > bestDistance + (settings.stallDistance ?? 2)) {
              bestDistance = state.distance;
              progressTime = state.timeMs;
            }
            if (state.timeMs - progressTime >= (settings.stallSeconds ?? 12) * 1000) outcome = 'stalled';
            else if (state.timeMs >= (settings.timeoutSeconds ?? 480) * 1000) outcome = 'timeout';
          }
        }
        accumulated -= tickMs;
        if (outcome) finishRaw = rawNow;
        // Feed every lap transition into the native clock even if several steps
        // elapsed between two monitor refreshes.
        present(rawNow);
        if (outcome) break;
      }
      if (state !== previous) refreshPicture(rawNow);
      if (outcome) finish({ state, outcome, edges, cruise });
    } catch (error) {
      fail(error);
    }
  };

  return {
    setVolume,
    pause(value) {
      paused = value;
      lastRaw = undefined;
    },
    close() {
      if (closed) return;
      closed = true;
      race.dispose();
      void policy?.release();
    },
  };
}
