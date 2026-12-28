/**
 * Argument engine — a coherent argument with ZERO inference.
 *
 * Two bots get opposite sides of a topic (referee, manager, keeper, formation)
 * with affinity to their club. Bot A emits a claim type from a fixed taxonomy
 * (blame, praise, prediction, stat, insult-lite). Bot B (rebutter) picks a
 * reply pattern registered against that claim type. Three rounds max, then a
 * third bot interjects to settle or escalate.
 */
const TOPICS = ['referee', 'manager', 'keeper', 'formation'];

// Claim taxonomy → canned claim templates (filled from match_state).
const CLAIMS = {
  blame: ['that is on the {topic}, {score} is on them', 'the {topic} cost us at {minute}’'],
  praise: ['credit to the {topic} for {score}', 'the {topic} got that right, {score}'],
  prediction: ['we lose this if the {topic} does not change, {score}', '{home} win from here, {score}'],
  stat: ['{home} have done nothing with the ball, {score}', 'look at the numbers on the {topic}, {score}'],
  'insult-lite': ['shocking {topic} again, {score}', 'the {topic} is asleep, {score}'],
};

// Rebutter replies registered against each claim type.
const REPLIES = {
  blame: ['blame the {topic}? they were set up to fail at {score}', 'the {topic} is easy to blame, {score}'],
  praise: ['praise for the {topic} after {score}? wait until FT', 'fair, the {topic} earned it at {score}'],
  prediction: ['you said that at {score} — cones and go', 'bold prediction on {score}, let us see'],
  stat: ['numbers can say anything at {score}', 'the {topic} numbers are fine, watch the game'],
  'insult-lite': ['insult-lite is easy from the sofa, {score}', 'the {topic} heard you, {score}'],
};

// Third bot settles or escalates after round 3.
const SETTLE = {
  settle: ['let us call it, {score}, the {topic} can wait', 'agree with both, {score}, move on'],
  escalate: ['escalate it then, {score}, {topic} debate after FT', 'this {topic} argument is not ending, {score}'],
};

const CLAIM_TYPES = Object.keys(CLAIMS);

function fill(text, state, topic) {
  return String(text)
    .replace(/\{home\}/g, state.home_team || 'home')
    .replace(/\{away\}/g, state.away_team || 'away')
    .replace(/\{score\}/g, `${state.home_score ?? 0}-${state.away_score ?? 0}`)
    .replace(/\{minute\}/g, String(state.minute ?? ''))
    .replace(/\{topic\}/g, topic || 'referee');
}

function pick(arr, rng) { return arr[Math.floor(rng() * arr.length) % arr.length]; }

/**
 * Run the argument scaffolding for a room. Returns an array of
 * { round, speakerRole: 'claim'|'rebuttal'|'settle', claimType, text, topic }
 * — callers map speakers to actual persona ids.
 */
function runArgument({ state, topic, rng = Math.random, maxRounds = 3 }) {
  const chosenTopic = topic && TOPICS.includes(topic) ? topic : pick(TOPICS, rng);
  const claimType = pick(CLAIM_TYPES, rng);
  const lines = [];
  for (let round = 1; round <= maxRounds; round++) {
    const claimTpl = pick(CLAIMS[claimType], rng);
    lines.push({ round, speakerRole: 'claim', claimType, topic: chosenTopic,
      text: fill(claimTpl, state, chosenTopic) });
    const replyTpl = pick(REPLIES[claimType], rng);
    lines.push({ round, speakerRole: 'rebuttal', claimType, topic: chosenTopic,
      text: fill(replyTpl, state, chosenTopic) });
  }
  const verdict = rng() < 0.5 ? 'settle' : 'escalate';
  lines.push({ round: maxRounds + 1, speakerRole: 'settle', claimType, topic: chosenTopic,
    text: fill(pick(SETTLE[verdict], rng), state, chosenTopic), verdict });
  return lines;
}

module.exports = { runArgument, CLAIM_TYPES, TOPICS };
