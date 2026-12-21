// Scoring rules for Scrabble Hold'em, shared by the server (require) and the
// browser (plain <script>). This is the single source of truth for how a word
// scores: the server uses it to validate and score every submission, the page
// uses it for the live score while a player builds a word.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Scoring = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const VOWELS = 'AEIOU';
  const isVowelChar = (c) => VOWELS.includes(String(c).toUpperCase());

  const POSITION_NAMES = {
    start: 'first', end: 'last', middle: 'in the middle', second: '2nd',
    penultimate: '2nd-to-last', center: 'the centre of an odd-length word', centerAny: 'the centre',
  };

  function effectText(multiplier, bonus) {
    const parts = [];
    if (multiplier > 1) parts.push(`×${multiplier}`);
    if (bonus) parts.push(bonus > 0 ? `+${bonus}` : `${bonus}`);
    return parts.join(' ');
  }

  // Score a word given its tiles in order.
  //   tiles: [{ letter, points, isModifier }] — isModifier marks the community
  //          die that carries this round's modifier. A tile's letter can be two
  //          characters ("Qu"), which counts as two letters.
  //   modifier: the round's modifier (see MODIFIERS in server.js), or null.
  // Returns { score, letters: [{ letter, points, boosted }], bonus,
  //           modifierUsed, modifierApplies, status } where status is a short
  // explanation of whether the modifier applied (null if its die is unused).
  function scoreTiles(tiles, modifier) {
    const modIndex = modifier ? tiles.findIndex(t => t.isModifier) : -1;
    const modifierUsed = modIndex >= 0;

    let letterCount = 0;
    for (const t of tiles) letterCount += t.letter.length;

    let applies = false;
    let multiplier = 1;
    let bonus = 0;
    let status = null;

    if (modifierUsed) {
      const modTile = tiles[modIndex];
      const modLetter = modTile.letter;
      const modLen = modLetter.length;
      let modPos = 0;
      for (let i = 0; i < modIndex; i++) modPos += tiles[i].letter.length;
      const covers = (pos) => pos >= modPos && pos < modPos + modLen;

      switch (modifier.type) {
        case 'multiply':
          applies = true;
          multiplier = modifier.multiplier;
          status = `${modLetter} scores ×${modifier.multiplier}`;
          break;

        case 'position': {
          const p = modifier.position;
          if (p === 'start') applies = modPos === 0;
          else if (p === 'end') applies = modPos + modLen === letterCount;
          else if (p === 'middle') applies = modPos > 0 && modPos + modLen < letterCount;
          else if (p === 'second') applies = covers(1);
          else if (p === 'penultimate') applies = letterCount >= 2 && covers(letterCount - 2);
          else if (p === 'center') applies = letterCount % 2 === 1 && covers(Math.floor(letterCount / 2));
          else if (p === 'centerAny') applies = covers(Math.floor((letterCount - 1) / 2)) || covers(Math.ceil((letterCount - 1) / 2));
          if (applies) {
            multiplier = modifier.multiplier;
            if (typeof modifier.bonus === 'number') bonus = modifier.bonus;
            status = `${modLetter} is ${POSITION_NAMES[p] || p} → ${effectText(multiplier, bonus)}`;
          } else {
            status = `${modLetter} must be ${POSITION_NAMES[p] || p}`;
          }
          break;
        }

        case 'length':
          if ((modifier.minLength && letterCount >= modifier.minLength)
            || (modifier.exactLength && letterCount === modifier.exactLength)
            || (modifier.maxLength && letterCount <= modifier.maxLength)) {
            applies = true;
            bonus = modifier.bonus || 0;
            multiplier = modifier.multiplier || 1;
            status = `${letterCount}-letter word → ${effectText(multiplier, bonus)}`;
          } else {
            const need = modifier.minLength ? `${modifier.minLength}+`
              : (modifier.maxLength ? `${modifier.maxLength} or fewer` : `exactly ${modifier.exactLength}`);
            status = `${letterCount} letters, needs ${need}`;
          }
          break;

        case 'parity': {
          const isOdd = letterCount % 2 === 1;
          if ((modifier.parity === 'odd') === isOdd) {
            applies = true;
            bonus = modifier.bonus;
            status = `${letterCount} letters is ${modifier.parity} → ${effectText(1, bonus)}`;
          } else {
            status = `${letterCount} letters isn't ${modifier.parity}`;
          }
          break;
        }

        case 'neighbor': {
          const prev = modIndex > 0 ? tiles[modIndex - 1] : null;
          const next = modIndex < tiles.length - 1 ? tiles[modIndex + 1] : null;
          if ((prev && isVowelChar(prev.letter.slice(-1))) || (next && isVowelChar(next.letter[0]))) {
            applies = true;
            multiplier = modifier.multiplier;
            status = `${modLetter} is next to a vowel → ×${multiplier}`;
          } else {
            status = `${modLetter} needs a vowel beside it`;
          }
          break;
        }

        case 'composition': {
          let vowels = 0;
          for (const t of tiles) for (const c of t.letter) if (isVowelChar(c)) vowels++;
          const consonants = letterCount - vowels;
          const kind = modifier.compositionType;
          if ((kind === 'balanced' && vowels === consonants)
            || (kind === 'vowelRich' && vowels > consonants)
            || (kind === 'vowelCount' && vowels >= (modifier.minVowels || 0))
            || (kind === 'consonantCount' && consonants >= (modifier.minConsonants || 0))) {
            applies = true;
            bonus = modifier.bonus;
            status = `${vowels} vowels, ${consonants} consonants → ${effectText(1, bonus)}`;
          } else if (kind === 'balanced') {
            status = `${vowels} vowels vs ${consonants} consonants, needs equal`;
          } else if (kind === 'vowelRich') {
            status = `${vowels} vowels vs ${consonants} consonants, needs more vowels`;
          } else if (kind === 'vowelCount') {
            status = `${vowels} vowels, needs ${modifier.minVowels}+`;
          } else {
            status = `${consonants} consonants, needs ${modifier.minConsonants}+`;
          }
          break;
        }

        case 'bonus':
          applies = true;
          bonus = modifier.bonus;
          status = `${modLetter} used → ${effectText(1, bonus)}`;
          break;
      }
    }

    let base = 0;
    const letters = tiles.map((t, i) => {
      const boosted = i === modIndex && applies && multiplier > 1;
      const points = boosted ? t.points * multiplier : t.points;
      base += points;
      return { letter: t.letter, points, boosted };
    });

    return {
      score: base + bonus,
      letters,
      bonus,
      modifierUsed,
      modifierApplies: applies,
      status,
    };
  }

  // "A(1) + B(2)×3 + 4 = 11" style breakdown, used in logs and results.
  function breakdownText(result) {
    let text = result.letters.map(l => `${l.letter}(${l.points})`).join(' + ');
    if (result.bonus) text += result.bonus > 0 ? ` + ${result.bonus}` : ` - ${Math.abs(result.bonus)}`;
    return `${text} = ${result.score}`;
  }

  // Build scoring tiles from tile ids ("community-2", "player-0").
  // Returns null if an id is malformed, missing, or repeated.
  function tilesFromIds(tileIds, communityDice, playerDice, modifier) {
    if (!Array.isArray(tileIds)) return null;
    const seen = new Set();
    const tiles = [];
    for (const id of tileIds) {
      const m = /^(community|player)-(\d+)$/.exec(String(id));
      if (!m || seen.has(id)) return null;
      seen.add(id);
      const index = Number(m[2]);
      const die = m[1] === 'community' ? communityDice?.[index] : playerDice?.[index];
      if (!die || !die.letter) return null;
      tiles.push({
        id,
        letter: String(die.letter),
        points: Number(die.points) || 0,
        source: m[1],
        isModifier: m[1] === 'community' && !!modifier && index === modifier.dieIndex,
      });
    }
    return tiles;
  }

  // What a modifier is worth, for its badge: "×3", "+4", "×2 +3". The badge
  // shows the reward because codes for the condition ("-2", "BAL") read as
  // something else; the condition is spelled out next to it.
  function modifierBadge(modifier) {
    return modifier ? effectText(modifier.multiplier || 1, modifier.bonus || 0) : '';
  }

  // Plain-language explanation of a modifier on a given letter, for players.
  // (The modifier's own `desc` is kept verbatim for the bot prompt.)
  // Returns { condition, effect }: "Use R as the first letter" / "R scores ×2".
  function describeModifier(modifier, letter) {
    if (!modifier) return null;
    const L = letter || 'this letter';
    const mult = `${L} scores ×${modifier.multiplier}`;
    const plus = (n) => `+${n} points`;
    switch (modifier.type) {
      case 'multiply':
        return { condition: `Use ${L}`, effect: mult };
      case 'position': {
        const where = {
          start: 'as the first letter', end: 'as the last letter', middle: 'anywhere but first or last',
          second: 'as the 2nd letter', penultimate: 'as the 2nd-to-last letter',
          center: 'in the exact middle of an odd-length word', centerAny: 'in the middle of the word',
        }[modifier.position] || '';
        return { condition: `Use ${L} ${where}`.trim(), effect: mult };
      }
      case 'length': {
        const size = modifier.minLength ? `${modifier.minLength}+ letter` : (modifier.maxLength ? `${modifier.maxLength}-or-fewer letter` : `${modifier.exactLength}-letter`);
        const parts = [];
        if (modifier.multiplier > 1) parts.push(mult);
        if (modifier.bonus) parts.push(plus(modifier.bonus));
        return { condition: `Use ${L} in a ${size} word`, effect: parts.join(' and ') };
      }
      case 'parity':
        return { condition: `Use ${L} in a word with an ${modifier.parity} number of letters`, effect: plus(modifier.bonus) };
      case 'neighbor':
        return { condition: `Use ${L} right next to a vowel`, effect: mult };
      case 'composition': {
        const how = {
          balanced: 'as many vowels as consonants', vowelRich: 'more vowels than consonants',
          vowelCount: `${modifier.minVowels}+ vowels`, consonantCount: `${modifier.minConsonants}+ consonants`,
        }[modifier.compositionType] || 'the right mix of letters';
        return { condition: `Use ${L} in a word with ${how}`, effect: plus(modifier.bonus) };
      }
      case 'bonus':
        return { condition: `Use ${L}`, effect: plus(modifier.bonus) };
      default:
        return { condition: `Use ${L}`, effect: modifier.desc || '' };
    }
  }

  return { scoreTiles, breakdownText, tilesFromIds, describeModifier, modifierBadge, isVowelChar };
});
