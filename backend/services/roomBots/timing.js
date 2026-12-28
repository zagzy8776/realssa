/**
 * Timing, cooldowns and volume caps for room chat.
 *
 *  • weighted picker with a recency cooldown — nothing repeats within 40 messages
 *  • no persona speaks twice inside 25 seconds
 *  • room cap of 18 messages a minute
 *  • randomised 1–12 second delays
 */
const RECENCY_WINDOW = 40;      // messages to remember for repeat-suppression
const PERSONA_MIN_GAP_MS = 25000;
const ROOM_CAP_PER_MIN = 18;
const DELAY_MIN_MS = 1000;
const DELAY_MAX_MS = 12000;
const MAX_BOTS_PER_TOPIC = 4;

class TimingController {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.recentLines = [];              // last RECENCY_WINDOW message leads
    this.personaLastSpoke = new Map();  // personaId -> ts
    this.roomTimestamps = [];           // message times in the current minute
    this.topicSpeakers = new Map();     // topic -> Set(personaId)
  }

  /** Track a posted message (for recency/room-cap accounting). */
  record(message, personaId, topic) {
    const lead = String(message || '').slice(0, 40).toLowerCase();
    this.recentLines.push(lead);
    if (this.recentLines.length > RECENCY_WINDOW) this.recentLines.shift();
    const t = this.now();
    this.roomTimestamps.push(t);
    this.roomTimestamps = this.roomTimestamps.filter(x => t - x < 60000);
    if (personaId != null) this.personaLastSpoke.set(personaId, t);
    if (topic) {
      if (!this.topicSpeakers.has(topic)) this.topicSpeakers.set(topic, new Set());
      this.topicSpeakers.get(topic).add(personaId);
    }
  }

  isRepeat(line) {
    const lead = String(line || '').slice(0, 40).toLowerCase();
    return this.recentLines.includes(lead);
  }

  roomCapReached() {
    const t = this.now();
    this.roomTimestamps = this.roomTimestamps.filter(x => t - x < 60000);
    return this.roomTimestamps.length >= ROOM_CAP_PER_MIN;
  }

  topicFull(topic) {
    return (this.topicSpeakers.get(topic)?.size || 0) >= MAX_BOTS_PER_TOPIC;
  }

  personaCanSpeak(personaId) {
    const last = this.personaLastSpoke.get(personaId) || 0;
    return (this.now() - last) >= PERSONA_MIN_GAP_MS;
  }

  /**
   * Weighted pick among eligible personas (speaking_weight), respecting
   * the per-persona 25s gap and the room cap. Returns a persona or null.
   */
  pickPersona(personas, rng = Math.random, topic = null) {
    if (this.roomCapReached()) return null;
    const eligible = personas.filter(p =>
      this.personaCanSpeak(p.id) &&
      (!topic || !this.topicFull(topic) || (this.topicSpeakers.get(topic)?.has(p.id)))
    );
    if (!eligible.length) return null;
    const total = eligible.reduce((s, p) => s + (p.speaking_weight || 1), 0);
    let r = rng() * total;
    for (const p of eligible) {
      r -= (p.speaking_weight || 1);
      if (r <= 0) return p;
    }
    return eligible[eligible.length - 1];
  }

  /** Random delay (1–12s) before a bot's message. */
  nextDelayMs(rng = Math.random) {
    return Math.floor(DELAY_MIN_MS + rng() * (DELAY_MAX_MS - DELAY_MIN_MS));
  }
}

module.exports = {
  TimingController, RECENCY_WINDOW, PERSONA_MIN_GAP_MS,
  ROOM_CAP_PER_MIN, DELAY_MIN_MS, DELAY_MAX_MS, MAX_BOTS_PER_TOPIC,
};
