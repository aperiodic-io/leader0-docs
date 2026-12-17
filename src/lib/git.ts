import { execFileSync } from 'node:child_process';

const run = (args: readonly string[]) => {
  try {
    return execFileSync('git', args, { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
};

// A shallow clone dates every older file to its oldest fetched commit, a date that is not real.
const shallow = run(['rev-parse', '--is-shallow-repository']) !== 'false';

/**
 * When a file under the repository was first and last committed, as the sitemap's lastmod and the
 * articles' dates. Nothing for an uncommitted file or in a shallow clone.
 */
export function gitDates(file: string): { created?: Date; modified?: Date } {
  if (shallow) return {};
  const times = run(['log', '--format=%ct', '--', file])
    .split('\n')
    .filter(Boolean)
    .map((seconds) => new Date(Number(seconds) * 1000));

  return { created: times.at(-1), modified: times.at(0) };
}
