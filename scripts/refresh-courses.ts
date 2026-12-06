#!/usr/bin/env node
/**
 * UW Course Data Refresh Script
 *
 * Phase 1 — Course data
 *   Fetches the full course catalog from the UW OpenData API v3, parses
 *   prerequisite / antirequisite strings, and writes data/raw_courses.ts.
 *
 * Phase 2 — Program scaffold
 *   Fetches all undergraduate majors from the Kuali academic-calendar API,
 *   parses their HTML requirement descriptions, and writes generated scaffold
 *   files to data/generated/ (faculties, majors, reqs, terms).
 *
 * Run:
 *   npx tsx scripts/refresh-courses.ts
 *   npx tsx scripts/refresh-courses.ts --courses-only
 *   npx tsx scripts/refresh-courses.ts --scaffold-only
 */

import 'dotenv/config';
import * as fs   from "fs";
import * as path from "path";
import { PREREQS_OVERRIDE } from "../data/overrides/prereqs";
import { UNITS_OVERRIDE } from "../data/overrides/units";

// ─────────────────────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────────────────────

const API_KEY    = process.env.UW_API_KEY;
const BASE_URL   = "https://openapi.data.uwaterloo.ca";
const TERMS_BACK = 3;

const KUALI_BASE    = "https://uwaterloocm.kuali.co/api/v1/catalog";
const KUALI_CATALOG = "67e557ed6ed2fe2bd3a38956"; // 2026-2027 Undergraduate Studies

const args            = process.argv.slice(2);
const RUN_COURSES     = !args.includes("--scaffold-only");
const RUN_SCAFFOLD    = !args.includes("--courses-only");

// ─────────────────────────────────────────────────────────────────────────────
// Inline Types  (not imported from the app to keep the script standalone)
// ─────────────────────────────────────────────────────────────────────────────

type RequisiteLogic = "AND" | "OR";
interface Requisite {
  type: RequisiteLogic;
  reqs: (string | Requisite)[];
}

type MajorId  = "cs" | "ds" | "se" | "math";
type MajorTag = MajorId | "any";

interface RawCourse {
  code:         string;
  title:        string;
  units:        number;
  description?: string;
  prereqs:      Requisite[];
  antireqs:     string[];
  tags:         string[];
  majors:       MajorTag[];
  exclMajors?:  MajorId[];
  offered?:     string[];
}

// ── Requirement types (mirrored from types/index.ts) ─────────────────────────

interface RequirementRule {
  prefixes?: string[];
  minLevel?: number;
  maxLevel?: number;
}

type SubGroupType = "at-most" | "at-least" | "exactly" | "and" | "or" | "elective";

interface SubGroup {
  title?:           string;
  type:             SubGroupType;
  count:            number;
  requiredCourse?:  string;
  courses:          string[];
  subGroups?:       SubGroup[];
  rules?:           RequirementRule[];
  canDoubleCount?:  boolean;
}

type RequirementGroupType = "required" | "elective" | "list-one-of" | "complex";

interface RequirementGroup {
  title:         string;
  type:          RequirementGroupType;
  color:         string;
  core?:         boolean;
  courses:       string[];
  minCourses?:   number;
  minSubGroups?: number;
  rules?:        RequirementRule[];
  subGroups?:    SubGroup[];
  canDoubleCount?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// UW OpenData API Types
// ─────────────────────────────────────────────────────────────────────────────

interface ApiTerm {
  termCode:      string;
  name:          string;
  termBeginDate: string;
}

interface ApiCourse {
  courseId?:                    string;
  courseOfferNumber?:           number;
  termCode?:                    string;
  subjectCode?:                 string;
  catalogNumber?:               string;
  title?:                       string;
  description?:                 string;
  requirementsDescription?:     string;
  associatedAcademicGroupCode?: string;
}

interface UWSubject {
  code:                     string;
  name:                     string;
  associatedAcademicOrgCode?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Kuali API Types
// ─────────────────────────────────────────────────────────────────────────────

interface KualiProgram {
  pid:    string;
  id:     string;
  code:   string;
  title:  string;
  undergraduateCredentialType?: { name: string; id: string };
  fieldOfStudy?: { name: string; id: string };
  catalogActivationDate?: string;
}

interface KualiProgramDetail extends KualiProgram {
  courseRequirementsNoUnits?: string;
  requirements?:              string; // alternate field used by some programs
  requiredCoursesTermByTerm?: string;
  courseListsNew?:            string;
  facultyCalendarDisplay?:    { name: string };
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP
// ─────────────────────────────────────────────────────────────────────────────

async function apiGet<T>(endpoint: string): Promise<T> {
  const url = `${BASE_URL}${endpoint}`;
  const res = await fetch(url, {
    headers: { "X-API-KEY": API_KEY!, Accept: "application/json" },
  });
  if (res.status === 404) return [] as unknown as T;
  if (!res.ok) throw new Error(`GET ${endpoint} → HTTP ${res.status}`);
  return res.json() as Promise<T>;
}

async function kualiGet<T>(endpoint: string): Promise<T> {
  const url = `${KUALI_BASE}${endpoint}`;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`Kuali GET ${endpoint} → HTTP ${res.status}`);
  return res.json() as Promise<T>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Concurrency pool
// ─────────────────────────────────────────────────────────────────────────────

async function pool<T, R>(
  items: T[],
  fn: (item: T, index: number) => Promise<R>,
  limit: number,
  onProgress?: (done: number, total: number) => void
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let done = 0;

  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
      done++;
      onProgress?.(done, items.length);
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// ─────────────────────────────────────────────────────────────────────────────
// Prerequisite / Antirequisite Parser
// ─────────────────────────────────────────────────────────────────────────────

interface ParsedSections {
  prereq?:  string;
  antireq?: string;
  coreq?:   string;
  note?:    string;
}

function splitSections(raw: string): ParsedSections {
  if (!raw) return {};

  const markers: Array<{ key: keyof ParsedSections; re: RegExp }> = [
    { key: "prereq",  re: /\bPrereq(?:uisites?)?\s*:/i },
    { key: "antireq", re: /\bAntireq(?:uisites?)?\s*:/i },
    { key: "coreq",   re: /\bCoreq(?:uisites?)?\s*:/i  },
    { key: "note",    re: /\bNote\s*:/i                 },
  ];

  const found: Array<{ key: keyof ParsedSections; start: number; end: number }> = [];

  for (const { key, re } of markers) {
    const m = re.exec(raw);
    if (m && m.index !== undefined) {
      found.push({ key, start: m.index, end: m.index + m[0].length });
    }
  }
  found.sort((a, b) => a.start - b.start);

  const result: ParsedSections = {};
  for (let i = 0; i < found.length; i++) {
    const { key, end } = found[i];
    const next = found[i + 1]?.start ?? raw.length;
    result[key] = raw.slice(end, next).trim().replace(/[.,\s]+$/, "");
  }
  return result;
}

const COURSE_RE = /\b([A-Z]{2,8})\s+(\d{3}[A-Z]?)\b/g;

function hasCourseCode(text: string): boolean {
  COURSE_RE.lastIndex = 0;
  return COURSE_RE.test(text);
}

function uniqueCodes(codes: string[]): string[] {
  return [...new Set(codes)];
}

function cleanRequirementText(text: string): string {
  return text
    .replace(/\b1\s+of\b/gi, "one of")
    .replace(/\b[Oo]ne\s+(?=[A-Z]{2,8}\s*\d{3})/g, "one of ")
    .replace(/\b([A-Z]{2,8})(\d{3})/g, "$1 $2")
    .replace(/\(minimum\s+\d+%?\)/gi, "")
    .replace(/\bwith\s+a\s+grade\s+of\s+at\s+least\s+\d+%?/gi, "")
    .replace(/\bwith\s+a\s+minimum\s+grade\s+of\s+\d+%?/gi, "")
    .replace(/\bcumulative\s+overall\s+average\s+of\s+at\s+least\s+\d+%?/gi, "")
    .replace(/\boverall\s+average\s+of\s+at\s+least\s+\d+%?/gi, "")
    .replace(/\bminimum\s+(?:cumulative\s+)?average\s+of\s+\d+%?/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function stripOuterParens(text: string): string {
  let s = text.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    let depth = 0;
    let wraps = true;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === "(") depth++;
      if (ch === ")") depth--;
      if (depth === 0 && i < s.length - 1) {
        wraps = false;
        break;
      }
    }
    if (!wraps) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function splitTopLevel(text: string, separator: "and" | "or" | "semicolon" | "comma"): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";

  const flush = () => {
    const part = cur.trim();
    if (part) parts.push(part);
    cur = "";
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") {
      depth++;
      cur += ch;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      cur += ch;
      continue;
    }

    if (depth === 0) {
      if (separator === "semicolon" && ch === ";") {
        flush();
        continue;
      }
      if (separator === "comma" && ch === ",") {
        flush();
        continue;
      }

      const wordMatch = separator === "and"
        ? text.slice(i).match(/^\s+(?:and|with)\s+/i) ?? (text[i] === "&" ? ["&"] : null)
        : separator === "or"
          ? text.slice(i).match(/^\s+or\s+/i)
          : null;
      if (wordMatch) {
        flush();
        i += wordMatch[0].length - 1;
        continue;
      }
    }

    cur += ch;
  }
  flush();
  return parts;
}

function codesFromText(text: string): string[] {
  const codes: string[] = [];
  let subjects: string[] = [];
  // Subjects can be cross-listed, e.g. "GDS/GEOG 387"
  const re = /\b(?:((?:[A-Z]{2,8}\s*\/\s*)*[A-Z]{2,8})\s*)?(\d{3}[A-Z]?)(?:((?:\/\d{3}[A-Z]?)+))?\b/g;
  let m: RegExpExecArray | null;

  while ((m = re.exec(text)) !== null) {
    if (m[1]) subjects = m[1].split("/").map(s => s.trim());
    if (subjects.length === 0) continue;
    const rest = m[3];
    const segs = rest ? rest.split("/").filter(Boolean).filter(s => /^\d{3}[A-Z]?$/.test(s)) : [];
    // "140/240L" means 140L or 240L, but "240/240E" means 240 or 240E
    const lastSeg = segs[segs.length - 1];
    const suffixMatch = lastSeg?.match(/^(\d{3})([A-Z])$/);
    const baseSuffix = suffixMatch && suffixMatch[1] !== m[2] && !/[A-Z]$/.test(m[2]) ? suffixMatch[2] : "";
    for (const number of [`${m[2]}${baseSuffix}`, ...segs]) {
      for (const subject of subjects) codes.push(`${subject} ${number}`);
    }
  }

  return uniqueCodes(codes);
}

const SKIP_PATTERNS = [
  /level\s+at\s+least/i,
  /students?\s+only\b/i,
  /not\s+open\s+to/i,
  /department\s+consent/i,
  /instructor\s+consent/i,
  /registration\s+restriction/i,
  /only\s+available/i,
];

function shouldSkipChunk(chunk: string): boolean {
  if (hasCourseCode(chunk)) return false;
  return SKIP_PATTERNS.some(re => re.test(chunk));
}

function parseChunk(chunk: string): Requisite | null {
  const cleaned = stripOuterParens(cleanRequirementText(chunk));
  if (!hasCourseCode(cleaned)) return null;

  const oneOfMatch = cleaned.match(/^(?:any\s+)?one\s+of\s+(.+)$/i);
  if (oneOfMatch) {
    // "One of A, B and C, D" means one of A, B plus one of C, D. "with" only introduces grades here,
    // and an added group ending in "or Level at least 3A" can be met without any of its courses.
    const groups = splitTopLevel(oneOfMatch[1].replace(/\bwith\b/gi, ""), "and")
      .filter((group, i) => i === 0 || !/\bor\s+level\s+at\s+least/i.test(group))
      .map(codesFromText)
      .filter(codes => codes.length > 0)
      .map((codes): Requisite => ({ type: codes.length === 1 ? "AND" : "OR", reqs: codes }));
    if (groups.length === 0) return null;
    if (groups.length === 1) return groups[0];
    return { type: "AND", reqs: groups };
  }

  const andParts = splitTopLevel(cleaned, "and");
  if (andParts.length > 1) {
    // Propagate the last subject prefix to chunks that start with a bare number (e.g. "140/240L")
    let lastSubjectPrefix = "";
    const subjectMatch = cleaned.match(/\b([A-Z]{2,8})\s+\d{3}/);
    if (subjectMatch) lastSubjectPrefix = subjectMatch[1];
    const normalizedParts = andParts.map(part => {
      if (/^\d{3}/.test(part.trim()) && lastSubjectPrefix) return `${lastSubjectPrefix} ${part.trim()}`;
      const m = part.match(/\b([A-Z]{2,8})\s+\d{3}/);
      if (m) lastSubjectPrefix = m[1];
      return part;
    });
    const reqs = normalizedParts.map(parseChunk).filter((r): r is Requisite => Boolean(r));
    if (reqs.length === 0) return null;
    if (reqs.length === 1) return reqs[0];
    return { type: "AND", reqs };
  }

  const orParts = splitTopLevel(cleaned, "or");
  if (orParts.length > 1) {
    // Propagate subject prefix to bare-number parts (e.g. "MUSIC 100 or 110")
    let lastSubjectPrefix = "";
    const subjectMatch = cleaned.match(/\b([A-Z]{2,8})\s+\d{3}/);
    if (subjectMatch) lastSubjectPrefix = subjectMatch[1];
    const normalizedOrParts = orParts.map(part => {
      if (/^\d{3}/.test(part.trim()) && lastSubjectPrefix) return `${lastSubjectPrefix} ${part.trim()}`;
      const m = part.match(/\b([A-Z]{2,8})\s+\d{3}/);
      if (m) lastSubjectPrefix = m[1];
      return part;
    });
    const reqs = normalizedOrParts
      .map((part) => {
        const req = parseChunk(part);
        if (req) return req;
        const codes = codesFromText(part);
        if (codes.length === 1) return codes[0];
        if (codes.length > 1) return { type: "OR", reqs: codes } satisfies Requisite;
        return null;
      })
      .filter((r): r is string | Requisite => Boolean(r));
    if (reqs.length === 0) return null;
    if (reqs.length === 1) return typeof reqs[0] === "string" ? { type: "AND", reqs: [reqs[0]] } : reqs[0];
    return { type: "OR", reqs };
  }

  const commaParts = splitTopLevel(cleaned, "comma");
  if (commaParts.length > 1) {
    let lastSubjectPrefix = "";
    const subjectMatch = cleaned.match(/\b([A-Z]{2,8})\s+\d{3}/);
    if (subjectMatch) lastSubjectPrefix = subjectMatch[1];
    const normalizedCommaParts = commaParts.map(part => {
      if (/^\d{3}/.test(part.trim()) && lastSubjectPrefix) return `${lastSubjectPrefix} ${part.trim()}`;
      const m = part.match(/\b([A-Z]{2,8})\s+\d{3}/);
      if (m) lastSubjectPrefix = m[1];
      return part;
    });
    const reqs = normalizedCommaParts.map(parseChunk).filter((r): r is Requisite => Boolean(r));
    if (reqs.length > 1) return { type: "AND", reqs };
  }

  const codes = codesFromText(cleaned);
  if (codes.length === 0) return null;
  if (codes.length === 1) return { type: "AND", reqs: [codes[0]] };
  // Slash-separated codes are OR alternatives (e.g. "MATH 138/148")
  if (/\//.test(cleaned)) return { type: "OR", reqs: codes };
  return { type: "AND", reqs: codes };
}

function combinePrereqsAndCoreqs(prereqs: Requisite[], coreqs: Requisite[]): Requisite[] {
  if (coreqs.length === 0) return prereqs;
  if (prereqs.length === 0) return coreqs;

  return [...prereqs, ...coreqs];
}

function parsePrereqs(section: string): Requisite[] {
  if (!section) return [];
  const groups = splitTopLevel(cleanRequirementText(section), "semicolon");
  const result: Requisite[] = [];
  for (const group of groups) {
    if (shouldSkipChunk(group)) continue;
    const req = parseChunk(group);
    if (req) result.push(req);
  }
  return result;
}

function parseAntireqs(section: string): string[] {
  if (!section) return [];
  return codesFromText(section);
}

// ─────────────────────────────────────────────────────────────────────────────
// Major Restriction Parser
// ─────────────────────────────────────────────────────────────────────────────

const PROGRAM_PATTERNS: Array<{ re: RegExp; id: MajorId }> = [
  { re: /data\s+science/i,                                  id: "ds"   },
  { re: /computer\s+science|^BCS$/i,                        id: "cs"   },
  { re: /software\s+engineering|^BSE$/i,                    id: "se"   },
  { re: /actuarial/i,                                        id: "math" },
  { re: /statistics/i,                                       id: "math" },
  { re: /combinatorics/i,                                    id: "math" },
  { re: /pure\s+math/i,                                      id: "math" },
  { re: /applied\s+math/i,                                   id: "math" },
  { re: /^BMath$/i,                                          id: "math" },
  { re: /mathematical|mathematics|^math$/i,                  id: "math" },
];

function programToId(raw: string): MajorId | null {
  const s = raw.replace(/\(.*?\)/g, "").trim();
  for (const { re, id } of PROGRAM_PATTERNS) {
    if (re.test(s)) return id;
  }
  return null;
}

function splitProgramList(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") { depth++; cur += ch; continue; }
    if (ch === ")") { depth--; cur += ch; continue; }
    if (depth > 0)  { cur += ch; continue; }
    if (ch === ",") { parts.push(cur.trim()); cur = ""; continue; }
    if (text.slice(i).match(/^\s+or\s+/i)) {
      const mLen = text.slice(i).match(/^\s+or\s+/i)![0].length;
      parts.push(cur.trim());
      cur = "";
      i += mLen - 1;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts.filter(Boolean);
}

interface MajorRestriction {
  majors:     MajorTag[];
  exclMajors?: MajorId[];
}

function parseMajorRestrictions(sections: ParsedSections): MajorRestriction {
  const combined = [sections.prereq, sections.note].filter(Boolean).join(" ");
  const inclusions = new Set<MajorId>();
  const exclusions = new Set<MajorId>();

  for (const m of combined.matchAll(/([A-Za-z][^;.]*?)\s+students?\s+only\b/gi)) {
    for (const part of splitProgramList(m[1])) {
      const id = programToId(part);
      if (id) inclusions.add(id);
    }
  }
  for (const m of combined.matchAll(/not\s+open\s+to\s+([^.;]+?)\s+students?\b/gi)) {
    for (const part of splitProgramList(m[1])) {
      const id = programToId(part);
      if (id) exclusions.add(id);
    }
  }

  return {
    majors:     inclusions.size > 0 ? [...inclusions] : ["any"],
    exclMajors: exclusions.size > 0 ? [...exclusions] : undefined,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Term Utilities
// ─────────────────────────────────────────────────────────────────────────────

function termToSeason(code: string): "F" | "W" | "S" | null {
  const d = code.slice(-1);
  if (d === "9") return "F";
  if (d === "1") return "W";
  if (d === "5") return "S";
  return null;
}

function recentTerms(terms: ApiTerm[], n: number): string[] {
  const today = new Date().toISOString();
  return [...terms]
    .filter(t => t.termBeginDate <= today)
    .sort((a, b) => b.termCode.localeCompare(a.termCode))
    .slice(0, n)
    .map(t => t.termCode);
}

// ─────────────────────────────────────────────────────────────────────────────
// TypeScript Serialiser — raw courses
// ─────────────────────────────────────────────────────────────────────────────

function serReq(r: Requisite): string {
  const reqs = r.reqs
    .map(x => (typeof x === "string" ? JSON.stringify(x) : serReq(x)))
    .join(", ");
  return `{ type: "${r.type}", reqs: [${reqs}] }`;
}

function serCourse(c: RawCourse): string {
  const lines: string[] = [];
  lines.push(`    code: ${JSON.stringify(c.code)}`);
  lines.push(`    title: ${JSON.stringify(c.title)}`);
  lines.push(`    units: ${c.units}`);
  if (c.description) {
    const desc = c.description.replace(/\s+/g, " ").trim();
    lines.push(`    description: ${JSON.stringify(desc)}`);
  }
  if (c.prereqs.length === 0) {
    lines.push(`    prereqs: []`);
  } else {
    const inner = c.prereqs.map(r => `      ${serReq(r)}`).join(",\n");
    lines.push(`    prereqs: [\n${inner}\n    ]`);
  }
  lines.push(`    antireqs: [${c.antireqs.map(a => JSON.stringify(a)).join(", ")}]`);
  lines.push(`    tags: []`);
  lines.push(`    majors: [${c.majors.map(m => JSON.stringify(m)).join(", ")}]`);
  if (c.exclMajors && c.exclMajors.length > 0) {
    lines.push(`    exclMajors: [${c.exclMajors.map(m => JSON.stringify(m)).join(", ")}]`);
  }
  if (c.offered && c.offered.length > 0) {
    lines.push(`    offered: [${c.offered.map(o => JSON.stringify(o)).join(", ")}]`);
  }
  return `  {\n${lines.join(",\n")}\n  }`;
}

function generateCourseOutput(courses: RawCourse[], generatedAt: string): string {
  const sorted = [...courses].sort((a, b) => a.code.localeCompare(b.code));
  return `// AUTO-GENERATED — do not edit by hand.
// Run \`npm run refresh-courses\` to update.
// Last refreshed: ${generatedAt}

import type { CourseMap } from "@/types";

type RawCourse = Omit<CourseMap[string], "leadsTo">;

export const RAW_COURSES: RawCourse[] = [
${sorted.map(serCourse).join(",\n")}
];
`;
}

// ─────────────────────────────────────────────────────────────────────────────
// HTML Parsing Utilities  (Kuali academic calendar)
// ─────────────────────────────────────────────────────────────────────────────

/** Strip HTML tags, decode entities, collapse whitespace */
function htmlText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ").replace(/&#\d+;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Extract UW course codes from Kuali HTML links */
function extractCodes(html: string): string[] {
  const codes = new Set<string>();
  // Kuali links: <a href="#/courses/view/ID">CS246</a>  or  CS 246 with a space
  const re = /<a[^>]*href="#\/courses\/view\/[^"]*"[^>]*>([A-Z]{2,8})\s*(\d{3}[A-Z]?)<\/a>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) codes.add(`${m[1]} ${m[2]}`);
  return [...codes];
}

/**
 * Parse the "Complete N of" or "Complete all" count from a Kuali rule-view
 * text segment. Returns "all" for "complete all" rules, a number otherwise.
 */
function parseCompleteN(text: string): number | "all" {
  const clean = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  if (/complete\s+all/i.test(clean)) return "all";
  // "complete N of", "complete a total of N", "complete N courses/lecture/..."
  // "no more than N from", "at most N from"
  const m = /complete\s+(?:a\s+total\s+of\s+)?(\d+)/i.exec(clean)
         ?? /\bno\s+more\s+than\s+(\d+)/i.exec(clean)
         ?? /\bat\s+most\s+(\d+)/i.exec(clean);
  if (m) return parseInt(m[1]);
  // "one of …" / "any one of …" / "select one of …" / "one course from"
  if (/\bone\s+(?:of|course)\b/i.test(clean)) return 1;
  return "all";
}

/**
 * Extract individual rule blocks from a section.
 * Each Kuali ruleView <li data-test="ruleView-X"> is a self-contained rule.
 * Splits by that marker so each segment contains exactly one rule's courses.
 */
function parseSectionRules(secHTML: string): SubGroup[] {
  const subGroups: SubGroup[] = [];

  // Split on <li data-test="ruleView-  (only <li>, not <div data-test="ruleView-...-result">)
  const parts = secHTML.split('<li data-test="ruleView-');

  // Check the section preamble (before the first ruleView) for a section-level count.
  // Kuali sometimes puts "Complete 1 of the following" in the section header, not inside ruleViews.
  const sectionCount = parseCompleteN(parts[0]);

  // Track a count from a count-only ruleView (has count text but no course codes).
  // Kuali sometimes puts "Complete N ..." in one <li> and the course pool in the next.
  let pendingCount: number | "all" = "all";

  for (const rawPart of parts.slice(1)) {
    // Nested <section> elements (List 2, List 3, …) appear AFTER the ruleView closes.
    // Their preambles (e.g. "Complete all of the following") would contaminate count
    // detection for the current ruleView, so truncate at the first <section> boundary.
    const part = rawPart.split("<section>")[0];

    const codes = extractCodes(part);
    if (!codes.length) {
      // Count-only ruleView — save count to apply to the next ruleView that has courses.
      const n = parseCompleteN(part);
      if (n !== "all") pendingCount = n;
      continue;
    }

    let n = parseCompleteN(part);
    // Apply pending count if this ruleView has no explicit count of its own.
    if (n === "all" && pendingCount !== "all") n = pendingCount;
    pendingCount = "all"; // consume pending after each course-bearing ruleView
    // Fall back to the section-level count when the ruleView itself has no count directive.
    if (n === "all" && sectionCount !== "all") n = sectionCount;
    // Detect "or" connectors between linked courses as an implicit "complete 1 of" signal.
    if (n === "all" && codes.length > 1) {
      const noLinks = part.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, "§");
      if (/§[^§]*\bor\b[^§]*§/i.test(noLinks)) n = 1;
    }

    if (n === "all") {
      subGroups.push({ type: "at-least", count: codes.length, courses: codes });
    } else if (n === 1) {
      subGroups.push({ type: "at-most", count: 1, courses: codes });
    } else {
      subGroups.push({ type: "at-least", count: n, courses: codes });
    }
  }

  // Fallback: if no ruleView items, treat the whole section as one block
  if (subGroups.length === 0) {
    const codes = extractCodes(secHTML);
    if (codes.length > 0) {
      const n = parseCompleteN(secHTML);
      if (n === "all") {
        subGroups.push({ type: "at-least", count: codes.length, courses: codes });
      } else if (n === 1) {
        subGroups.push({ type: "at-most", count: 1, courses: codes });
      } else {
        subGroups.push({ type: "at-least", count: n, courses: codes });
      }
    }
  }

  return subGroups;
}

/**
 * Parse a Kuali courseRequirementsNoUnits HTML string into RequirementGroup[].
 * Each <section> becomes one or two groups:
 *   - "complete all" rules  → type:"required" (flat course list)
 *   - "complete N of M" rules → type:"complex" (choice subGroups)
 * When both kinds exist in a section, two groups are emitted so they render
 * as separate cards in the Progress tab.
 */
function parseRequirementsHTML(html: string): RequirementGroup[] {
  if (!html) return [];
  const groups: RequirementGroup[] = [];
  const COLORS = [
    "#EC4899","#38BDF8","#FCD34D","#81C784","#4DB6AC",
    "#F59E0B","#A855F7","#60A5FA","#F87171","#34D399",
    "#A3E635","#22D3EE","#FB923C","#E879F9","#6EE7B7",
  ];
  let ci = 0;

  // Match top-level <section> blocks (non-greedy, but sections may nest — iterate depth)
  let depth = 0, secStart = -1;
  const topSections: string[] = [];
  for (let i = 0; i < html.length - 8; i++) {
    if (html.slice(i, i + 9) === "<section>") {
      if (depth === 0) secStart = i;
      depth++;
    } else if (html.slice(i, i + 10) === "</section>") {
      depth--;
      if (depth === 0 && secStart >= 0) {
        topSections.push(html.slice(secStart, i + 10));
        secStart = -1;
      }
    }
  }

  for (const secHTML of topSections) {
    const titleM = /data-testid="grouping-label"[^>]*>\s*<span>([\s\S]*?)<\/span>/i.exec(secHTML);
    const title = titleM ? htmlText(titleM[1]) : "Requirements";
    if (!title) continue;

    const subGroups = parseSectionRules(secHTML);
    if (!subGroups.length) continue;

    // Partition: "complete all" rules vs "choose N of M" rules
    const coreGroups   = subGroups.filter(sg => sg.type === "at-least" && sg.count === sg.courses.length);
    const choiceGroups = subGroups.filter(sg => !(sg.type === "at-least" && sg.count === sg.courses.length));
    const hasBoth = coreGroups.length > 0 && choiceGroups.length > 0;

    if (coreGroups.length > 0) {
      const courses = [...new Set(coreGroups.flatMap(sg => sg.courses))];
      groups.push({
        title,
        type:  "required",
        color: COLORS[ci++ % COLORS.length],
        core:  true,
        courses,
      });
    }

    if (choiceGroups.length > 0) {
      groups.push({
        title:     hasBoth ? `${title} — Additional` : title,
        type:      "complex",
        color:     COLORS[ci++ % COLORS.length],
        courses:   [],
        subGroups: choiceGroups,
      });
    }
  }

  return groups;
}

/**
 * Parse Kuali requiredCoursesTermByTerm HTML (SE-style term-by-term schedule).
 * Each non-empty <section> maps to the next term (1A → 1B → … → 4B).
 *
 * Co-listed courses (e.g. AE 123 / CIVE 123 / ENVE 123 / GEOE 123) share the
 * same course number and represent the same slot — only the first is kept.
 * Graduate-level (5xx+) courses are also filtered out.
 */
function parseTermByTermHTML(html: string): Record<string, string[]> {
  const TERM_KEYS = ["1A","1B","2A","2B","3A","3B","4A","4B"];
  const plan: Record<string, string[]> = {};
  TERM_KEYS.forEach(t => { plan[t] = []; });

  const isUndergrad = (code: string) => {
    const lv = parseInt(code.match(/\d{3}/)?.[0] ?? "0");
    return lv >= 100 && lv < 500;
  };

  // Within a term, multiple codes sharing the same number are co-listed variants.
  // Keep only the first occurrence.
  const dedupeCoListed = (codes: string[]): string[] => {
    const seen = new Set<string>();
    return codes.filter(code => {
      const num = code.match(/\d{3}[A-Z]?/)?.[0];
      if (!num || seen.has(num)) return false;
      seen.add(num);
      return true;
    });
  };

  const secRe = /<section>([\s\S]*?)<\/section>/g;
  let sm: RegExpExecArray | null;
  let idx = 0;

  while ((sm = secRe.exec(html)) !== null && idx < TERM_KEYS.length) {
    const secHTML = sm[1];
    const parts   = secHTML.split('<li data-test="ruleView-');
    let codes: string[];

    if (parts.length > 1) {
      codes = [];
      for (const part of parts.slice(1)) {
        const ruleCodes = extractCodes(part).filter(isUndergrad);
        if (!ruleCodes.length) continue;
        const noLinks = part.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, "§");
        // "or" connectors between links → explicit co-listed group, keep first
        if (ruleCodes.length > 1 && /§[^§]*\bor\b[^§]*§/i.test(noLinks)) {
          codes.push(ruleCodes[0]);
        } else {
          codes.push(...ruleCodes);
        }
      }
    } else {
      codes = extractCodes(secHTML).filter(isUndergrad);
    }

    if (codes.length > 0) {
      plan[TERM_KEYS[idx]] = dedupeCoListed(codes);
      idx++;
    }
  }

  return plan;
}

/**
 * Derive a suggested term plan from requirement groups.
 * Only uses courses from "required" groups and "at-least count == length" subgroups
 * (i.e. courses that MUST be taken, not optional electives).
 * Distributes by course level: 1xx → 1A/1B, 2xx → 2A/2B, etc.
 */

// When picking a representative from a "choose one" alternative group, prefer
// standard UW Math stream courses over lower-level or advanced variants.
const PREFERRED_COURSES = new Set([
  "MATH 135","MATH 136","MATH 137","MATH 138",
  "MATH 235","MATH 237","MATH 239",
  "CS 135","CS 136","CS 136L",
  "CO 250","STAT 230","STAT 231",
]);
function pickRepresentative(courses: string[]): string {
  return courses.find(c => PREFERRED_COURSES.has(c)) ?? courses[0];
}

// Force core UW Math stream courses into the correct term rather than letting
// the band sorter scatter them.
const FIXED_TERM: Record<string, string> = {
  "MATH 135": "1A", "MATH 137": "1A", "CS 135": "1A",
  "MATH 136": "1B", "MATH 138": "1B", "CS 136": "1B", "CS 136L": "1B",
  "MATH 235": "2A", "MATH 237": "2A", "STAT 230": "2A",
  "MATH 239": "2B", "CO 250": "2B", "STAT 231": "2B",
};

// When a preferred course is present, drop its advanced/lower-level sibling.
// Handles Kuali data anomalies that list both alternatives as "required".
const SUPERSEDES: Record<string, string[]> = {
  "MATH 135": ["MATH 145"],
  "MATH 136": ["MATH 146"],
  "MATH 137": ["MATH 147"],
  "MATH 138": ["MATH 148"],
  "MATH 235": ["MATH 245"],
  "MATH 237": ["MATH 247"],
  "MATH 239": ["MATH 249"],
  "STAT 230": ["STAT 220","STAT 221","STAT 241"],
  "STAT 231": ["STAT 220","STAT 221","STAT 241"],
  "CS 135":   ["CS 115","CS 116"],
  "CS 136":   ["CS 115","CS 116"],
  "CO 250":   ["CO 255"],
};
function dedupePreferred(courses: string[]): string[] {
  const set = new Set(courses);
  for (const [pref, others] of Object.entries(SUPERSEDES)) {
    if (set.has(pref)) others.forEach(o => set.delete(o));
  }
  return courses.filter(c => set.has(c));
}

function deriveTermPlan(groups: RequirementGroup[]): Record<string, string[]> {
  const TERMS = ["1A","1B","2A","2B","3A","3B","4A","4B"];
  const plan: Record<string, string[]> = {};
  TERMS.forEach(t => { plan[t] = []; });

  const required: string[] = [];
  for (const g of groups) {
    if (g.type === "required") {
      required.push(...g.courses);
    } else if (g.type === "complex" && g.subGroups) {
      for (const sg of g.subGroups) {
        if (sg.type === "at-least" && sg.count >= sg.courses.length && sg.courses.length > 0) {
          required.push(...sg.courses);
        } else if ((sg.type === "at-most" || sg.type === "at-least") && sg.count === 1 && sg.courses.length > 0) {
          required.push(pickRepresentative(sg.courses));
        }
      }
    }
  }

  const unique  = dedupePreferred([...new Set(required)]);
  const isLab   = (c: string) => /^[A-Z]{2,8} \d{3}L$/.test(c);
  const labs    = unique.filter(isLab);
  const nonLabs = unique.filter(c => !isLab(c)).sort((a, b) => {
    const la = parseInt(a.match(/\d{3}/)?.[0] ?? "100");
    const lb = parseInt(b.match(/\d{3}/)?.[0] ?? "100");
    return la - lb;
  });

  const MAX_PER_TERM = 6;

  // Place non-lab courses with per-term cap, overflowing to later bands if full.
  for (const code of nonLabs) {
    if (FIXED_TERM[code]) {
      plan[FIXED_TERM[code]].push(code);
      continue;
    }
    const level   = parseInt(code.match(/\d{3}/)?.[0] ?? "100");
    const bandIdx = Math.min(Math.floor((level - 100) / 100), 3);
    let placed = false;
    // Try natural band first, then later bands.
    for (let b = bandIdx; b < 4 && !placed; b++) {
      const tA = TERMS[b * 2];
      const tB = TERMS[b * 2 + 1];
      if (plan[tA].length <= plan[tB].length && plan[tA].length < MAX_PER_TERM) {
        plan[tA].push(code); placed = true;
      } else if (plan[tB].length < MAX_PER_TERM) {
        plan[tB].push(code); placed = true;
      } else if (plan[tA].length < MAX_PER_TERM) {
        plan[tA].push(code); placed = true;
      }
    }
    // Overflow: scan every term for any slot still under the cap.
    if (!placed) {
      for (const t of TERMS) {
        if (plan[t].length < MAX_PER_TERM) { plan[t].push(code); placed = true; break; }
      }
    }
    // True last resort (all 8 terms at cap): append to last term.
    if (!placed) plan[TERMS[TERMS.length - 1]].push(code);
  }

  // Place each lab in the same term as its parent; labs don't count toward the cap.
  for (const lab of labs) {
    const parent = lab.slice(0, -1); // "CS 136L" → "CS 136"
    let placed = false;
    for (const t of TERMS) {
      if (plan[t].includes(parent)) {
        plan[t].push(lab);
        placed = true;
        break;
      }
    }
    if (!placed) {
      // Parent is an elective (not in plan) — place by level, uncapped.
      const level   = parseInt(lab.match(/\d{3}/)?.[0] ?? "100");
      const bandIdx = Math.min(Math.floor((level - 100) / 100), 3);
      plan[TERMS[bandIdx * 2]].push(lab);
    }
  }

  return plan;
}

// ─────────────────────────────────────────────────────────────────────────────
// Slug / ID Utilities
// ─────────────────────────────────────────────────────────────────────────────

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-+/g, "-");
}

function toExportConst(slug: string): string {
  return slug.toUpperCase().replace(/-/g, "_");
}

function toPascalCase(slug: string): string {
  return slug
    .split("-")
    .map(p => p.charAt(0).toUpperCase() + p.slice(1))
    .join("");
}

// Only the 6 main faculties are supported. All joint/college faculties are merged into one of these.
const FACULTY_SLUG_MAP: Record<string, string> = {
  "faculty of mathematics":                             "mathematics",
  "faculty of engineering":                             "engineering",
  "faculty of science":                                 "science",
  "faculty of arts":                                    "arts",
  "faculty of environment":                             "environment",
  "faculty of health":                                  "health",
  "faculty of applied health sciences":                 "health",
  "faculties of engineering and mathematics":           "engineering",
  "faculties of arts and mathematics":                  "mathematics",
  "faculties of arts and environment":                  "environment",
  "faculty of arts with st. jerome's university":       "arts",
  "faculty of arts with st. jerome’s university":  "arts",
  "faculty of arts with conrad grebel university college": "arts",
  "faculty of arts with renison university college":    "arts",
  "renison university college":                         "arts",
  "st. jerome's university":                            "arts",
  "st. paul's university college":                      "arts",
};

const FACULTY_COLORS: Record<string, string> = {
  mathematics:  "#FFD54F",
  engineering:  "#A855F7",
  science:      "#4ADE80",
  arts:         "#F97316",
  environment:  "#34D399",
  health:       "#60A5FA",
  "st-jeromes": "#FB923C",
  renison:      "#E879F9",
  grebel:       "#A3E635",
  "st-pauls":   "#22D3EE",
};

// ─────────────────────────────────────────────────────────────────────────────
// RequirementGroup / SubGroup Serialisers
// ─────────────────────────────────────────────────────────────────────────────

function serSubGroup(sg: SubGroup, indent: number): string {
  const I  = " ".repeat(indent);
  const II = " ".repeat(indent + 2);
  const parts: string[] = [];

  if (sg.title !== undefined)       parts.push(`${II}title: ${JSON.stringify(sg.title)}`);
  parts.push(`${II}type: ${JSON.stringify(sg.type)}`);
  parts.push(`${II}count: ${sg.count}`);
  if (sg.requiredCourse)            parts.push(`${II}requiredCourse: ${JSON.stringify(sg.requiredCourse)}`);

  if (sg.courses.length > 0) {
    parts.push(`${II}courses: [${sg.courses.map(c => JSON.stringify(c)).join(", ")}]`);
  } else {
    parts.push(`${II}courses: []`);
  }

  if (sg.subGroups?.length) {
    const inner = sg.subGroups.map(s => serSubGroup(s, indent + 4)).join(",\n");
    parts.push(`${II}subGroups: [\n${inner}\n${II}]`);
  }
  if (sg.rules?.length) {
    parts.push(`${II}rules: [${sg.rules.map(r => JSON.stringify(r)).join(", ")}]`);
  }
  if (sg.canDoubleCount)            parts.push(`${II}canDoubleCount: true`);

  return `${I}{\n${parts.join(",\n")}\n${I}}`;
}

function serRequirementGroup(rg: RequirementGroup, indent: number): string {
  const I  = " ".repeat(indent);
  const II = " ".repeat(indent + 2);
  const parts: string[] = [];

  parts.push(`${II}title: ${JSON.stringify(rg.title)}`);
  parts.push(`${II}type: ${JSON.stringify(rg.type)}`);
  parts.push(`${II}color: ${JSON.stringify(rg.color)}`);
  if (rg.core)                       parts.push(`${II}core: true`);
  if (rg.minCourses !== undefined)   parts.push(`${II}minCourses: ${rg.minCourses}`);
  if (rg.minSubGroups !== undefined) parts.push(`${II}minSubGroups: ${rg.minSubGroups}`);

  if (rg.courses.length > 0) {
    const inner = rg.courses.map(c => `${II}  ${JSON.stringify(c)}`).join(",\n");
    parts.push(`${II}courses: [\n${inner}\n${II}]`);
  } else {
    parts.push(`${II}courses: []`);
  }

  if (rg.subGroups?.length) {
    const inner = rg.subGroups.map(s => serSubGroup(s, indent + 4)).join(",\n");
    parts.push(`${II}subGroups: [\n${inner}\n${II}]`);
  }
  if (rg.rules?.length) {
    parts.push(`${II}rules: [${rg.rules.map(r => JSON.stringify(r)).join(", ")}]`);
  }
  if (rg.canDoubleCount) parts.push(`${II}canDoubleCount: true`);

  return `${I}{\n${parts.join(",\n")}\n${I}}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Scaffold File Generators
// ─────────────────────────────────────────────────────────────────────────────

function generateReqsFile(
  exportConst: string,
  groups: RequirementGroup[],
  generatedAt: string,
): string {
  const banner = `// AUTO-GENERATED — do not edit by hand.
// Run \`npm run refresh-courses\` to update.
// Last refreshed: ${generatedAt}

import type { RequirementGroup } from "@/types";

`;
  if (groups.length === 0) {
    return `${banner}export const ${exportConst}_REQS: RequirementGroup[] = [];\n`;
  }
  const body = groups.map(g => serRequirementGroup(g, 2)).join(",\n");
  return `${banner}export const ${exportConst}_REQS: RequirementGroup[] = [\n${body}\n];\n`;
}

function generateTermsFile(
  exportConst: string,
  plan: Record<string, string[]>,
  generatedAt: string,
): string {
  const terms = Object.entries(plan)
    .map(([t, cs]) => `  ${JSON.stringify(t)}: [${cs.map(c => JSON.stringify(c)).join(", ")}]`)
    .join(",\n");
  return `// AUTO-GENERATED — do not edit by hand.
// Run \`npm run refresh-courses\` to update.
// Last refreshed: ${generatedAt}

export const ${exportConst}_PLAN = {\n${terms}\n};\n`;
}

interface MajorEntry {
  constName:  string;
  id:         string;
  name:       string;
  faculty:    string;
  color:      string;
  slug:       string;   // used for relative import paths
}

function generateMajorsFile(
  facultySlug:      string,
  entries:          MajorEntry[],
  subMajorEntries:  MajorEntry[],
  generatedAt:      string,
): string {
  const allEntries = [...entries, ...subMajorEntries];
  const imports = allEntries
    .map(e =>
      `import { ${toExportConst(e.slug)}_REQS  } from "../reqs/${e.slug}";\n` +
      `import { ${toExportConst(e.slug)}_PLAN } from "../terms/${e.slug}";`
    )
    .join("\n");

  const consts = allEntries
    .map(e => `const ${e.constName}: Major = {
  id:                ${JSON.stringify(e.id)},
  name:              ${JSON.stringify(e.name)},
  faculty:           ${JSON.stringify(e.faculty)},
  color:             ${JSON.stringify(e.color)},
  requirementGroups: ${toExportConst(e.slug)}_REQS,
  defaultTermPlan:   ${toExportConst(e.slug)}_PLAN,
};`)
    .join("\n\n");

  const mainRegistry = `export const ${toExportConst(facultySlug)}_MAJORS: Record<string, Major> = {\n${
    entries.map(e => `  ${JSON.stringify(e.id)}: ${e.constName}`).join(",\n")
  }\n};`;

  const subRegistry = subMajorEntries.length > 0
    ? `\nexport const ${toExportConst(facultySlug)}_SUB_MAJORS: Record<string, Major> = {\n${
        subMajorEntries.map(e => `  ${JSON.stringify(e.id)}: ${e.constName}`).join(",\n")
      }\n};`
    : "";

  return `// AUTO-GENERATED — do not edit by hand.
// Run \`npm run refresh-courses\` to update.
// Last refreshed: ${generatedAt}

import type { Major } from "../../../types";

${imports}

${consts}

${mainRegistry}${subRegistry}
`;
}

interface FacultyEntry {
  id:          string;
  name:        string;
  shortName:   string;
  color:       string;
  description: string;
  subjects:    string;
  majorIds:    string[];
}

function generateFacultiesFile(
  faculties: FacultyEntry[],
  generatedAt: string,
): string {
  const entries = faculties
    .map(f => `  ${JSON.stringify(f.id)}: {
    id:          ${JSON.stringify(f.id)},
    name:        ${JSON.stringify(f.name)},
    shortName:   ${JSON.stringify(f.shortName)},
    color:       ${JSON.stringify(f.color)},
    description: ${JSON.stringify(f.description)},
    subjects:    ${JSON.stringify(f.subjects)},
    majorIds:    [${f.majorIds.map(m => JSON.stringify(m)).join(", ")}],
  }`)
    .join(",\n");

  return `// AUTO-GENERATED — do not edit by hand.
// Run \`npm run refresh-courses\` to update.
// Last refreshed: ${generatedAt}

import type { FacultyMap } from "@/types";

export const FACULTIES: FacultyMap = {
${entries}
};

export const FACULTY_LIST = Object.values(FACULTIES);
export const DEFAULT_FACULTY_ID = ${JSON.stringify(faculties[0]?.id ?? "mathematics")};
`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────────────────────────────────────

async function main() {

  // ══════════════════════════════════════════════════════════════════════════
  // PHASE 1 — Course data  (raw_courses.ts)
  // ══════════════════════════════════════════════════════════════════════════

  if (RUN_COURSES) {
    // ── 1. Fetch all terms ─────────────────────────────────────────────────
    process.stdout.write("Fetching terms...");
    const allTerms = await apiGet<ApiTerm[]>("/v3/Terms");
    const termCodes = recentTerms(allTerms, TERMS_BACK);
    console.log(` ${termCodes.length} terms selected: ${termCodes.join(", ")}`);

    // ── 2. Fetch all courses for each term ─────────────────────────────────
    console.log(`\nFetching courses for ${termCodes.length} terms...`);
    const batchResults = await pool(
      termCodes,
      async (term, i) => {
        process.stdout.write(`\r  Fetching term ${i + 1}/${termCodes.length}: ${term}...`);
        const courses = await apiGet<ApiCourse[]>(`/v3/Courses/${term}`);
        if (!courses.length) throw new Error(`No courses returned for term ${term}`);
        return courses;
      },
      termCodes.length
    );
    console.log();

    // ── 3. Deduplicate ─────────────────────────────────────────────────────
    const byCode = new Map<string, { course: ApiCourse; termCode: string }>();
    const offeredByCode = new Map<string, Set<"F" | "W" | "S">>();

    for (let i = 0; i < termCodes.length; i++) {
      const courses = batchResults[i];
      if (!courses?.length) continue;
      const term   = termCodes[i];
      const season = termToSeason(term);

      for (const c of courses) {
        if (!c.subjectCode || !c.catalogNumber) continue;

        // Ignore Laurier courses (ending in 'W') unless it's a BUS course
        if (c.catalogNumber.endsWith("W") && c.subjectCode !== "BUS") continue;

        // Filter out non-standard catalog numbers (e.g. "BUS ----")
        if (!/^\d{3}[A-Z]*$/.test(c.catalogNumber)) continue;

        const code = `${c.subjectCode} ${c.catalogNumber}`;
        if (season) {
          if (!offeredByCode.has(code)) offeredByCode.set(code, new Set());
          offeredByCode.get(code)!.add(season);
        }
        const existing = byCode.get(code);
        if (!existing || term > existing.termCode) {
          byCode.set(code, { course: c, termCode: term });
        }
      }
    }

    const totalRecords = batchResults.reduce((n, a) => n + a.length, 0);
    console.log(`\nDeduplication: ${totalRecords} records → ${byCode.size} unique courses`);

    // ── 4. Parse each course ───────────────────────────────────────────────
    process.stdout.write("Parsing requirements...");
    const rawCourses: RawCourse[] = [];

    for (const [code, { course }] of byCode) {
      const catalogNum = code.split(" ").slice(1).join("");
      const level = parseInt(catalogNum, 10);
      if (level >= 500 || level < 100) continue;
      if (/transfer\s+credit/i.test(course.title ?? "") ||
          /transfer\s+credit/i.test(course.description ?? "")) continue;

      const req      = course.requirementsDescription ?? "";
      const sections = splitSections(req);
      const prereqs  = PREREQS_OVERRIDE[code] ?? combinePrereqsAndCoreqs(
        parsePrereqs(sections.prereq ?? ""),
        parsePrereqs(sections.coreq ?? ""),
      );
      const antireqs = parseAntireqs(sections.antireq ?? "").filter(c => c !== code);
      const { majors, exclMajors } = parseMajorRestrictions(sections);
      const offered  = offeredByCode.get(code);
      const offArr   = offered ? (["F","W","S"] as const).filter(s => offered.has(s)) : undefined;
      const lastChar = catalogNum.at(-1)?.toUpperCase();
      const autoUnits = lastChar === "L" ? 0.25 : lastChar === "R" ? 1.0 : 0.5;
      const units    = UNITS_OVERRIDE[code] ?? autoUnits;

      const raw: RawCourse = {
        code,
        title:    course.title?.trim() ?? code,
        units,
        majors,
        prereqs,
        antireqs,
        tags: [],
      };
      if (course.description?.trim()) raw.description = course.description.trim();
      if (exclMajors?.length)         raw.exclMajors   = exclMajors;
      if (offArr?.length)             raw.offered       = offArr;
      rawCourses.push(raw);
    }

    console.log(` ${rawCourses.length} courses parsed`);

    // ── 5. Stats ───────────────────────────────────────────────────────────
    const majorCounts: Record<string, number> = {};
    for (const c of rawCourses) {
      for (const m of c.majors) {
        majorCounts[m] = (majorCounts[m] ?? 0) + 1;
      }
    }
    console.log("\nMajor distribution (from program restrictions):");
    for (const [m, n] of Object.entries(majorCounts).sort((a, b) => b[1] - a[1])) {
      console.log(`  ${m.padEnd(8)} ${n}`);
    }

    // ── 6. Write raw_courses.ts ────────────────────────────────────────────
    const outPath = path.join(__dirname, "../data/raw_courses.ts");
    const generatedAt = new Date().toISOString().split("T")[0];
    fs.writeFileSync(outPath, generateCourseOutput(rawCourses, generatedAt), "utf8");
    console.log(`\nWrote ${rawCourses.length} courses to data/raw_courses.ts`);
  }

  if (!RUN_SCAFFOLD) return;

  // ══════════════════════════════════════════════════════════════════════════
  // PHASE 2 — Program scaffold  (data/generated/)
  // ══════════════════════════════════════════════════════════════════════════

  console.log("\n══ Program scaffold ══════════════════════════════════════════");

  // ── 7. Fetch UW subjects (for populating faculty subjects field) ───────
  process.stdout.write("Fetching UW subjects...");
  let uwSubjects: UWSubject[] = [];
  try {
    uwSubjects = await apiGet<UWSubject[]>("/v3/Subjects");
    console.log(` ${uwSubjects.length} subjects`);
  } catch {
    console.log(" (skipped — UW API unavailable)");
  }

  // subject code → raw org code (e.g. "MAT" → "MAT")
  const subjectOrgMap = new Map<string, string>();
  for (const s of uwSubjects) {
    if (s.associatedAcademicOrgCode) subjectOrgMap.set(s.code, s.associatedAcademicOrgCode);
  }

  // ── 8. Fetch all Kuali programs ────────────────────────────────────────
  process.stdout.write("Fetching Kuali programs...");
  const allPrograms = await kualiGet<KualiProgram[]>(`/programs/${KUALI_CATALOG}?q=`);
  const majorPrograms = allPrograms.filter(
    p => p.undergraduateCredentialType?.name === "Major"
  );
  console.log(` ${allPrograms.length} total → ${majorPrograms.length} majors`);

  // ── 9. Fetch program details (parallel, 8 concurrent) ─────────────────
  console.log(`\nFetching ${majorPrograms.length} program details...`);
  let fetchDone = 0;
  const programDetails = await pool(
    majorPrograms,
    async prog => {
      process.stdout.write(`\r  ${++fetchDone}/${majorPrograms.length}  `);
      return kualiGet<KualiProgramDetail>(`/program/${KUALI_CATALOG}/${prog.pid}`);
    },
    8
  );
  console.log();

  // ── 10. Parse requirements + group by faculty ──────────────────────────
  process.stdout.write("Parsing requirements HTML...");

  interface ProgramData {
    slug:        string;
    title:       string;
    name:        string;   // fieldOfStudy.name
    faculty:     string;   // raw faculty display name
    facultySlug: string;
    groups:      RequirementGroup[];
    plan:        Record<string, string[]>;
  }

  // Track used slugs per-faculty to avoid collisions
  const usedSlugs = new Map<string, number>();
  function uniqueSlug(base: string): string {
    const n = usedSlugs.get(base) ?? 0;
    usedSlugs.set(base, n + 1);
    return n === 0 ? base : `${base}-${n + 1}`;
  }

  const programDataList: ProgramData[] = [];
  const facultyMap = new Map<string, ProgramData[]>(); // facultySlug → programs

  const TERM_KEYS = ["1A","1B","2A","2B","3A","3B","4A","4B"] as const;

  for (const detail of programDetails) {
    const rawFaculty  = detail.facultyCalendarDisplay?.name ?? "Unknown Faculty";
    const facultySlug = FACULTY_SLUG_MAP[rawFaculty.toLowerCase()] ?? slugify(rawFaculty);
    const titleText   = htmlText(detail.title).trim();
    const fieldName   = detail.fieldOfStudy?.name ?? (titleText || "Unknown");
    // Slug from full title (preserves credential type for uniqueness), name from fieldOfStudy
    const baseSlug    = slugify(titleText || fieldName);
    const majorSlug   = uniqueSlug(baseSlug);

    let groups: RequirementGroup[] = [];
    let plan: Record<string, string[]> = Object.fromEntries(TERM_KEYS.map(t => [t, []]));

    if (detail.requiredCoursesTermByTerm) {
      // SE-style: term-by-term schedule + optional supplemental lists
      plan = parseTermByTermHTML(detail.requiredCoursesTermByTerm);
      const allCore = [...new Set(Object.values(plan).flat())];
      if (allCore.length > 0) {
        groups.push({
          title:   "Core Requirements",
          type:    "required",
          color:   FACULTY_COLORS[facultySlug] ?? "#888888",
          core:    true,
          courses: allCore,
        });
      }
      if (detail.courseListsNew) {
        groups.push(...parseRequirementsHTML(detail.courseListsNew));
      }
    } else if (detail.courseRequirementsNoUnits ?? detail.requirements) {
      groups = parseRequirementsHTML((detail.courseRequirementsNoUnits ?? detail.requirements)!);
      plan   = deriveTermPlan(groups);
    }
    // else: no requirements HTML in any known field — empty scaffold

    const pd: ProgramData = {
      slug:        majorSlug,
      title:       detail.title,
      name:        fieldName,
      faculty:     rawFaculty,
      facultySlug,
      groups,
      plan,
    };

    programDataList.push(pd);
    if (!facultyMap.has(facultySlug)) facultyMap.set(facultySlug, []);
    facultyMap.get(facultySlug)!.push(pd);
  }

  console.log(` ${programDataList.length} programs before dedup`);

  // ── 11. Deduplicate: one program per (facultySlug, fieldName) ─────────
  // Priority: exclude double-degree programs, prefer full Honours, then most courses.
  function countGroupCourses(groups: RequirementGroup[]): number {
    let n = 0;
    const scanSG = (sg: SubGroup) => { n += sg.courses.length; sg.subGroups?.forEach(scanSG); };
    for (const g of groups) { n += g.courses.length; g.subGroups?.forEach(scanSG); }
    return n;
  }

  function programPriority(title: string): number {
    if (/double\s+degree/i.test(title))                        return 0; // exclude joint double-degrees
    if (/joint\s+honour/i.test(title))                         return 1;
    if (/three.year\s+general|four.year\s+general/i.test(title)) return 2;
    if (/honour/i.test(title))                                  return 3; // standalone honours = best
    return 2;
  }

  const bestByKey = new Map<string, ProgramData>();
  for (const pd of programDataList) {
    const key = `${pd.facultySlug}\0${pd.name}`;
    const cur    = bestByKey.get(key);
    const curPri = cur ? programPriority(cur.title) : -1;
    const pdPri  = programPriority(pd.title);
    if (
      !cur ||
      pdPri > curPri ||
      (pdPri === curPri && countGroupCourses(pd.groups) > countGroupCourses(cur.groups))
    ) {
      bestByKey.set(key, pd);
    }
  }

  // Assign clean slugs: use fieldName slug; for cross-faculty name collisions append faculty slug
  const slugUsedBy = new Map<string, string>(); // base → first facultySlug that claimed it
  const finalPrograms: ProgramData[] = [...bestByKey.values()].map(pd => {
    const base  = slugify(pd.name);
    const first = slugUsedBy.get(base);
    if (!first) {
      slugUsedBy.set(base, pd.facultySlug);
      return { ...pd, slug: base };
    }
    return { ...pd, slug: `${base}-${pd.facultySlug}` };
  });

  // Rebuild faculty map from deduplicated programs
  const finalFacultyMap = new Map<string, ProgramData[]>();
  for (const pd of finalPrograms) {
    if (!finalFacultyMap.has(pd.facultySlug)) finalFacultyMap.set(pd.facultySlug, []);
    finalFacultyMap.get(pd.facultySlug)!.push(pd);
  }

  console.log(`${finalPrograms.length} programs after dedup`);

  // ── 11b. Math top-level / sub-major structure ─────────────────────────
  // "Mathematics" is the BMath parent.  Programs listed in MATH_TOP_LEVEL_NAMES
  // are surfaced as independent top-level majors alongside Mathematics.
  // Everything else becomes a BMath specialization (sub-major) with the BMath
  // core requirement groups prepended.
  const SUBMAJOR_FACULTY = "mathematics";
  const SUBMAJOR_PARENT_NAME = "Mathematics";
  // fieldOfStudy.name values that should be top-level majors, not specializations.
  const MATH_TOP_LEVEL_NAMES = new Set([
    "Computer Science",
    "Data Science",
    "Computing and Financial Management",
  ]);

  const mathParent = finalPrograms.find(
    pd => pd.facultySlug === SUBMAJOR_FACULTY && pd.name === SUBMAJOR_PARENT_NAME
  );
  const mathTopLevelExtras = finalPrograms.filter(
    pd => pd.facultySlug === SUBMAJOR_FACULTY && MATH_TOP_LEVEL_NAMES.has(pd.name)
  );
  const mathSubMajorPrograms = finalPrograms.filter(
    pd => pd.facultySlug === SUBMAJOR_FACULTY &&
          pd.name !== SUBMAJOR_PARENT_NAME &&
          !MATH_TOP_LEVEL_NAMES.has(pd.name)
  );

  // Map from facultySlug → sub-major ProgramData[] (used when generating majors files)
  const subMajorFacultyMap = new Map<string, ProgramData[]>();

  if (mathParent && mathSubMajorPrograms.length > 0) {
    // Rename parent groups to "BMath Core — …" so they're distinct from program-specific groups
    const coreGroups = mathParent.groups.map(g => ({
      ...g,
      title: `BMath Core — ${g.title}`,
      core: true,
    }));
    // Prepend the BMath core groups to each sub-major so students see the full picture,
    // then re-derive the term plan so core courses appear in the sample schedule.
    for (const sub of mathSubMajorPrograms) {
      sub.groups = [...coreGroups, ...sub.groups];
      sub.plan   = deriveTermPlan(sub.groups);
    }
    subMajorFacultyMap.set(SUBMAJOR_FACULTY, mathSubMajorPrograms);
    // Surface the parent + top-level extras as top-level majors for the faculty
    finalFacultyMap.set(SUBMAJOR_FACULTY, [mathParent, ...mathTopLevelExtras]);
  }

  // ── 12. Prepare output directories ────────────────────────────────────
  const genDir    = path.join(__dirname, "../data/generated");
  const reqsDir   = path.join(genDir, "reqs");
  const termsDir  = path.join(genDir, "terms");
  const majorsDir = path.join(genDir, "majors");

  for (const d of [genDir, reqsDir, termsDir, majorsDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const generatedAt = new Date().toISOString().split("T")[0];

  // ── 13. Write per-major reqs + terms files ────────────────────────────
  // Remove stale files from previous runs
  const currentSlugs       = new Set(finalPrograms.map(pd => pd.slug));
  const currentFacultySlugs = new Set(finalFacultyMap.keys());
  for (const dir of [reqsDir, termsDir]) {
    for (const file of fs.readdirSync(dir).filter(f => f.endsWith(".ts"))) {
      if (!currentSlugs.has(file.slice(0, -3))) fs.unlinkSync(path.join(dir, file));
    }
  }
  for (const file of fs.readdirSync(majorsDir).filter(f => f.endsWith(".ts"))) {
    if (!currentFacultySlugs.has(file.slice(0, -3))) fs.unlinkSync(path.join(majorsDir, file));
  }

  for (const pd of finalPrograms) {
    const ec = toExportConst(pd.slug);
    fs.writeFileSync(
      path.join(reqsDir, `${pd.slug}.ts`),
      generateReqsFile(ec, pd.groups, generatedAt),
      "utf8"
    );
    fs.writeFileSync(
      path.join(termsDir, `${pd.slug}.ts`),
      generateTermsFile(ec, pd.plan, generatedAt),
      "utf8"
    );
  }

  // ── 14. Write per-faculty majors files ────────────────────────────────
  for (const [facultySlug, programs] of finalFacultyMap) {
    const color = FACULTY_COLORS[facultySlug] ?? "#888888";
    const toEntry = (pd: ProgramData): MajorEntry => ({
      constName: toPascalCase(pd.slug),
      id:        pd.slug,
      name:      pd.name,
      faculty:   facultySlug,
      color,
      slug:      pd.slug,
    });
    const entries         = programs.map(toEntry);
    const subMajorEntries = (subMajorFacultyMap.get(facultySlug) ?? []).map(toEntry);
    fs.writeFileSync(
      path.join(majorsDir, `${facultySlug}.ts`),
      generateMajorsFile(facultySlug, entries, subMajorEntries, generatedAt),
      "utf8"
    );
  }

  // ── 15. Derive subjects per faculty from programs ─────────────────────
  const facultySubjects = new Map<string, Set<string>>();
  for (const pd of finalPrograms) {
    if (!facultySubjects.has(pd.facultySlug)) facultySubjects.set(pd.facultySlug, new Set());
    const prefixSet = facultySubjects.get(pd.facultySlug)!;
    const allCodes = pd.groups.flatMap(g => [
      ...g.courses,
      ...(g.subGroups?.flatMap(sg => sg.courses) ?? []),
    ]);
    for (const code of allCodes) {
      const prefix = code.split(" ")[0];
      if (prefix) prefixSet.add(prefix);
    }
  }

  // ── 16. Write faculties.ts ─────────────────────────────────────────────
  const FACULTY_FULL_NAMES: Record<string, string> = {
    mathematics: "Faculty of Mathematics",
    engineering: "Faculty of Engineering",
    science:     "Faculty of Science",
    arts:        "Faculty of Arts",
    environment: "Faculty of Environment",
    health:      "Faculty of Health",
  };
  const facultyEntries: FacultyEntry[] = [...finalFacultyMap.entries()].map(([slug, programs]) => {
    const rawName  = FACULTY_FULL_NAMES[slug] ?? programs[0].faculty;
    const subjects = [...(facultySubjects.get(slug) ?? [])].sort().slice(0, 8).join(" · ");
    return {
      id:          slug,
      name:        rawName,
      shortName:   rawName.replace(/^Faculty of /, ""),
      color:       FACULTY_COLORS[slug] ?? "#888888",
      description: `${rawName} programs at the University of Waterloo.`,
      subjects:    subjects || slug.toUpperCase(),
      majorIds:    programs.map(p => p.slug),
    };
  });

  fs.writeFileSync(
    path.join(genDir, "faculties.ts"),
    generateFacultiesFile(facultyEntries, generatedAt),
    "utf8"
  );

  // ── 17. Summary ────────────────────────────────────────────────────────
  console.log(`\nScaffold written to data/generated/`);
  console.log(`  faculties.ts                   (${facultyEntries.length} faculties)`);
  console.log(`  reqs/   ${String(finalPrograms.length).padStart(3)} files`);
  console.log(`  terms/  ${String(finalPrograms.length).padStart(3)} files`);
  console.log(`  majors/ ${String(finalFacultyMap.size).padStart(3)} files`);
  console.log(`\nFaculty breakdown:`);
  for (const [slug, programs] of finalFacultyMap) {
    console.log(`  ${slug.padEnd(20)} ${programs.length} majors`);
  }
}

main().catch(err => {
  console.error("\nFatal:", err.message ?? err);
  process.exit(1);
});
