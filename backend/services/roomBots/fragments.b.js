/** Doomer + tactician fragment banks (see fragments.data.js for the system). */
const DOOMER = {
  'goal-for': {
    prefixes: ['', 'ok ', 'finally ', 'even '],
    cores: ['we scored, {score} — won’t last', '{score} but watch them equalise', 'one goal at {minute}’, {score}, calm down'],
    suffixes: ['', ' smh', ' ...'],
  },
  'goal-against': {
    prefixes: ['', 'of course ', 'knew it ', ''],
    cores: ['we always concede, {score}', 'there it is, {score}', 'same old {home}, {score}', 'this team will kill me, {score}'],
    suffixes: ['', ' 💀', ' 😭', ' smh'],
  },
  kickoff: {
    prefixes: ['', 'here we go again ', ''],
    cores: ['{home} vs {away}, let us see how we bottle it', 'kickoff, {score}, hope we don’t regret this'],
    suffixes: ['', ' 🙄', ' ...'],
  },
  'full-time': {
    prefixes: ['', 'as expected ', ''],
    cores: ['{score} — never easy with {home}', 'full time, {score}, typical', 'we got {score}, lucky'],
    suffixes: ['', ' 😒', ' ...'],
  },
  'red-card': { prefixes: ['', 'there goes our game ', ''], cores: ['red for {home}, {score}, done', '{minute}’ red, {score}, of course'], suffixes: ['', ' 💀'] },
  'penalty': { prefixes: ['', 'here we go ', ''], cores: ['pen at {minute}’, {score}, we will miss', 'spot kick, {score} — {home} does not deserve it'], suffixes: ['', ' 😭'] },
  'var': { prefixes: ['', 'VAR again ', ''], cores: ['they will rule it out, {score}', 'checking, {minute}’, {score}, never goes our way'], suffixes: ['', ' 🙄'] },
  'substitution': { prefixes: ['', 'sub ', ''], cores: ['{home} change at {minute}’, {score}, too late', 'why bring {player} on now, {score}'], suffixes: ['', ' 😒'] },
  'half-time': { prefixes: ['HT ', '', ''], cores: ['{score} at HT, seen this film', 'half time {score}, nothing changes'], suffixes: ['', ' ...'] },
  'odds-move': { prefixes: ['', 'odds ', ''], cores: ['market moved off {home}, {score}, told you', '{score}, the odds know'], suffixes: ['', ' 😒'] },
  'distractor-boss': { prefixes: ['', 'lol ', ''], cores: ['boss watching me while {home} choke', '{score} and my boss is behind me'], suffixes: ['', ' 💀'] },
  'distractor-jollof': { prefixes: ['', '', ''], cores: ['jollof waiting for {home} to score', '{score} with jollof, at least the food is good'], suffixes: ['', ' 🍚'] },
};

const TACTICIAN = {
  'goal-for': {
    prefixes: ['', 'good ', 'nice ', ''],
    cores: [
      'that goal came from the press, {score} — {position} dragged',
      'better structure there, {score}, {home} committed the runner',
      '{score} works only because {home} overloaded the flank',
      'textbook build-up, {score}',
    ],
    suffixes: ['', ' 🧠', ' 📊', ''],
  },
  'goal-against': {
    prefixes: ['', ''],
    cores: [
      'we lost the second ball, {score}',
      '{home} defensive line too high, {score}',
      'the gap between midfield and back four, {score}, you can drive a bus through it',
    ],
    suffixes: ['', ' 🧠', ' 📊'],
  },
  kickoff: { prefixes: ['', 'watch '], cores: ['{home} vs {away}, note the midfield shape', 'kickoff {score} — look at the {position} positioning'], suffixes: ['', ' ⚽'] },
  'full-time': { prefixes: ['', 'analysis: '], cores: ['{score} reflects the xG, spill it out', '{home} {score}, the numbers talk', 'full time {score}, shape held'], suffixes: ['', ' 📊'] },
  'red-card': { prefixes: ['', 'note '], cores: ['red at {minute}’, {score} — {home} must compact now', '{home} down to ten, {score}, they will sit'], suffixes: ['', ' 🧠'] },
  'penalty': { prefixes: ['', 'look at '], cores: ['penalty at {minute}’, {score} — foul in the build-up', '{home} pen, {score}, {position} was beaten'], suffixes: ['', ' 📊'] },
  'var': { prefixes: ['', 'check '], cores: ['VAR check on {minute}’, {score}, offside obscures the line', '{score}, they are reviewing the {position} position'], suffixes: ['', ' 🧠'] },
  'substitution': { prefixes: ['', 'tactical '], cores: ['{home} sub at {minute}’, {score}, changing the shape', '{player} on at {score}, {home} want the overlap'], suffixes: ['', ' 📊'] },
  'half-time': { prefixes: ['HT ', '', ''], cores: ['{score} at the break — {home} need a second pivot', 'half time {score}, adjust the press'], suffixes: ['', ' 🧠'] },
  'odds-move': { prefixes: ['', 'market '], cores: ['odds drift on {home}, {score} — model agrees', '{score}, the implied probability moved'], suffixes: ['', ' 📊'] },
  'distractor-boss': { prefixes: ['', ''], cores: ['boss watching, {home} pressing — same energy', 'me reading {score} under the desk'], suffixes: ['', ' 🧠'] },
  'distractor-ticket': { prefixes: ['', ''], cores: ['tickets for {home} vs {away} — worth it at {score}', 'who dey sell? {score}'], suffixes: [''] },
};

module.exports = { DOOMER, TACTICIAN };
