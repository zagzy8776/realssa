/** Public surface for the room-bot engine (no LLM anywhere). */
const { ARCHETYPES, ARCHETYPE_BY_ID, BEATS } = require('./archetypes');
const { generatePersonas } = require('./personas');
const { composeLine } = require('./fragments');
const { runArgument, CLAIM_TYPES, TOPICS } = require('./argumentEngine');
const { PersonaState } = require('./stateMachine');
const { TimingController } = require('./timing');
const { ensureRoom, loadPersonas, getMatchState } = require('./roomSchema');
const runner = require('./roomRunner');
const api = require('./roomApi');

module.exports = {
  ARCHETYPES, ARCHETYPE_BY_ID, BEATS,
  generatePersonas, composeLine,
  runArgument, CLAIM_TYPES, TOPICS,
  PersonaState, TimingController,
  ensureRoom, loadPersonas, getMatchState,
  ...runner, ...api,
};
