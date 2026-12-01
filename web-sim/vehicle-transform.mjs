const completedSlot = new Map([[1, 2], [3, 0], [4, 5], [6, 2]]);

// Driven by the physics clock. The renderer can run at an independent cadence.
export class VehicleTransform {
  constructor({ visual, clipMs }) {
    this.visual = visual;
    this.clipMs = clipMs;
    this.slot = 0;
    this.started = 0;
    this.duration = clipMs[0];
    this.previousPhysicsState = 0;
  }

  enter(slot, now, override = 0) {
    if (!Object.hasOwn(this.clipMs, slot)) return;
    this.slot = slot;
    this.started = now;
    this.duration = override || this.clipMs[slot];
  }

  advance(kart, now) {
    const input = kart.consumeKartAnimationInput();
    if (input) {
      const { transformTime, isTransformAutoCharge, autoChargeLowSpeed } = this.visual;
      const { displaySpeedKmh, dualMode, physicsState } = input;
      const charged = (isTransformAutoCharge && displaySpeedKmh > autoChargeLowSpeed) ||
        (physicsState > 2 && physicsState < 12);
      if (dualMode === 1 || dualMode === 2) {
        if (charged && this.slot === 2) this.enter(4, now, transformTime);
      } else if (physicsState !== 10 && (this.slot === 4 || this.slot === 5)) {
        this.enter(6, now);
      }
      if (charged && (this.slot === 0 || this.slot === 3)) this.enter(1, now, transformTime);
      if (!charged && (this.slot === 1 || this.slot === 2)) this.enter(3, now);
      this.started ||= now;
      if (now - this.started >= this.duration) this.enter(completedSlot.get(this.slot), now);
      kart.setAnimationSlot(this.slot);
    }
    const state = kart.runtime.physicsState;
    if (state === 10 && this.previousPhysicsState !== 10 && kart.runtime.dualBoosterMode === 3) {
      if (this.slot < 4) this.enter(4, 0, 1);
      kart.setAnimationSlot(this.slot);
    }
    this.previousPhysicsState = state;
  }
}
