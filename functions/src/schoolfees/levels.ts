// MIRROR of Register src/shared/classLevels.ts. Keep identical.
/**
 * Levels (e.g. "Grade 6") and the streams under them ("Grade 6A", "Grade 6B"). Fee structures can be saved for a whole level
 * (every stream) or for one stream; a stream's own structure always wins over its level's.
 * A class belongs to a level when it starts with the level's name and what follows is a stream name that does not begin with a digit
 * (so "Grade 10A" belongs to "Grade 10", never to "Grade 1").
 */
export function levelOf(classCode: string, levels: readonly string[]): string | null {
  if (levels.includes(classCode)) return classCode;
  let best: string | null = null;
  for (const lv of levels) {
    if (!classCode.startsWith(lv)) continue;
    const rest = classCode.slice(lv.length).trim();
    if (!rest || rest.length > 12 || /^\d/.test(rest)) continue;
    if (best === null || lv.length > best.length) best = lv;
  }
  return best;
}

/** Every class under a level, including the level itself when the school has no streams for it. */
export function classesOfLevel(level: string, classes: readonly string[], levels: readonly string[]): string[] {
  return classes.filter(c => c === level || levelOf(c, levels) === level);
}

/** Streams only (excludes the level itself). */
export function streamsOfLevel(level: string, classes: readonly string[], levels: readonly string[]): string[] {
  return classesOfLevel(level, classes, levels).filter(c => c !== level);
}
