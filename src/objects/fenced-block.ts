/**
 * Pulls a fenced code block out of a model's answer.
 *
 * A block ends only at a closing fence that stands alone on its own line and is
 * made of the same character as the opening fence, at least as long (CommonMark).
 * A ``` inside the code, in a regex literal or a string, therefore does not end
 * it (issue #39). A caller that can tell good code from bad passes `accept`, and
 * each closing fence is then tried in turn, which also recovers code holding a
 * lone ``` line inside a template literal.
 */

import { require } from '../core/contracts.js';

export interface FencedBlockOptions {
  /** Info strings accepted on the opening fence, e.g. ['javascript', 'js']. Absent: any. */
  languages?: string[];
  /** Also accept a fence with no info string. Default: true when `languages` is absent. */
  allowBare?: boolean;
  /** When given, the first body (by closing fence, in order) it accepts wins. */
  accept?: (body: string) => boolean;
}

const FENCE_LINE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)[^\n]*$/;

/** An `accept` for JSON blocks: the body parses as JSON. */
export function parsesAsJson(body: string): boolean {
  try {
    JSON.parse(body);
    return true;
  } catch {
    return false;
  }
}

/** True when `line` closes a block opened with `fence`. */
function closesFence(line: string, fence: string): boolean {
  const t = line.trim();
  return t.length >= fence.length && t[0] === fence[0] && /^(`+|~+)$/.test(t);
}

/**
 * The body of the first fenced block whose info string is wanted, or undefined
 * when there is none. An unterminated block runs to the end of the answer.
 */
export function extractFencedBlock(raw: string, options: FencedBlockOptions = {}): string | undefined {
  require(typeof raw === 'string', 'extractFencedBlock: raw must be a string');
  const lines = raw.split(/\r?\n/);
  const langs = options.languages?.map(l => l.toLowerCase());
  const allowBare = options.allowBare ?? !langs;

  for (let i = 0; i < lines.length; i++) {
    const open = FENCE_LINE.exec(lines[i]);
    if (!open) continue;
    const fence = open[1];
    const info = open[2].toLowerCase();
    const wanted = info === '' ? allowBare : (!langs || langs.includes(info));

    const closes: number[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (closesFence(lines[j], fence)) closes.push(j);
    }

    if (!wanted) {
      // Skip this block whole, so its closing fence is not read as an opening one.
      i = closes.length > 0 ? closes[0] : lines.length;
      continue;
    }

    if (closes.length === 0) return lines.slice(i + 1).join('\n');
    if (options.accept) {
      for (const j of closes) {
        const body = lines.slice(i + 1, j).join('\n');
        if (options.accept(body)) return body;
      }
    }
    return lines.slice(i + 1, closes[0]).join('\n');
  }
  return undefined;
}
