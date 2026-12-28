/**
 * Per-persona state machine: mood, stake, alertness, last-spoke timestamp.
 * Mood shifts on events (goal-for raises, goal-against drops) and gates which
 * line pools are eligible. Alertness drops after ~5 minutes of talking so bots
 * naturally go quiet; a recency/cooldown layer (timing.js) enforces volume.
 */
const MAX_ALERTNESS = 100;
const DECAY_PER_MINUTE = 20; // after 5 min talking, effectively silent

class PersonaState {
  constructor(persona, now = Date.now()) {
    this.persona = persona;
    this.mood = 0;          // -3..+3
    this.stake = 1;         // how invested
    this.alertness = MAX_ALERTNESS;
    this.lastSpokeAt = 0;
    this.lastMoodAt = now;
    this.spokeCount = 0;
  }

  /** Apply a match beat to this persona's mood. */
  onEvent(beat, now = Date.now()) {
    if (beat === 'goal-for') this.mood = Math.min(3, this.mood + 1);
    else if (beat === 'goal-against') this.mood = Math.max(-3, this.mood - 1);
    else if (beat === 'red-card') this.mood = Math.max(-3, this.mood - 1);
    else if (beat === 'penalty') this.stake = Math.min(3, this.stake + 0.5);
    this.lastMoodAt = now;
  }

  /** Decay alertness by elapsed time since last tick. */
  tick(now = Date.now()) {
    const minutes = Math.max(0, (now - this.lastMoodAt) / 60000);
    this.alertness = Math.max(0, this.alertness - minutes * DECAY_PER_MINUTE);
    this.lastMoodAt = now;
    return this.alertness;
  }

  canSpeak(now = Date.now(), minGapMs = 25000) {
    if (this.alertness <= 0) return false;
    return (now - this.lastSpokeAt) >= minGapMs;
  }

  markSpoke(now = Date.now()) {
    this.lastSpokeAt = now;
    this.spokeCount += 1;
  }

  /** Eligible mood gate: high mood → positive line pools, low → negative. */
  moodGate() {
    if (this.mood >= 1) return 'high';
    if (this.mood <= -1) return 'low';
    return 'any';
  }
}

module.exports = { PersonaState, MAX_ALERTNESS, DECAY_PER_MINUTE };
