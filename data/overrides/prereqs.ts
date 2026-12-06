import type { Requisite } from "../../types";

/**
 * Manual prerequisites for courses whose requirement text the refresh script can't parse.
 * Each entry replaces the course's parsed prerequisites and corequisites, so check it
 * against the academic calendar when the calendar year changes.
 */
export const PREREQS_OVERRIDE: Record<string, Requisite[]> = {
  "AMATH 350": [
    { type: "OR", reqs: ["MATH 106", "MATH 136", "MATH 146"] },
    { type: "OR", reqs: ["MATH 237", "MATH 247"] },
    { type: "OR", reqs: ["STAT 230", "STAT 240"] },
    { type: "OR", reqs: ["AFM 272", "ACTSC 291", "ACTSC 371", "ACTSC 372", "ECON 371", "BUS 393W"] },
  ],
  "BUS 223W": [
    { type: "AND", reqs: ["BUS 121W"] },
    { type: "OR", reqs: ["AFM 131", "BUS 111W"] },
    {
      type: "OR",
      reqs: [
        {
          type: "AND",
          reqs: [
            { type: "OR", reqs: ["AFM 101", "BUS 127W"] },
            { type: "OR", reqs: ["AFM 102", "BUS 247W"] },
          ],
        },
        { type: "OR", reqs: ["AFM 123", "BUS 237W"] },
      ],
    },
  ],
  // Everything except COMMST 101 only counts for Mathematics students
  "COMMST 228": [
    {
      type: "OR",
      reqs: [
        "COMMST 101", "COMMST 100", "COMMST 223", "EMLS 101", "EMLS 101R", "EMLS 102", "EMLS 102R",
        "EMLS 129", "EMLS 129R", "ENGL 109", "ENGL 129R",
      ],
    },
  ],
  // The API text says PSCI 315, the academic calendar says PSCI 314
  "ECON 322": [
    {
      type: "OR",
      reqs: [
        "AE 224", "AFM 113", "ARTS 280", "BME 213", "CHE 220", "CIVE 224", "ECE 203", "ECON 221",
        "ENVE 224", "GEOE 224", "LS 280", "SOC 280", "ME 202", "MSE 251", "NE 215", "PSCI 314",
        "PSYCH 292", "SDS 250R", "SRF 230", "STAT 202", "STAT 206", "STAT 211", "STAT 220",
        "STAT 230", "STAT 240", "SYDE 212",
      ],
    },
  ],
  "HLTH 358": [
    { type: "AND", reqs: ["PSYCH 101"] },
    {
      type: "OR",
      reqs: [
        { type: "AND", reqs: ["STAT 202", "BIOL 361"] },
        { type: "AND", reqs: ["KIN 232", "KIN 354"] },
        { type: "AND", reqs: ["PSYCH 261", "PSYCH 291", "PSYCH 292"] },
        { type: "AND", reqs: ["HLTH 204", { type: "OR", reqs: ["HLTH 205", "HLTH 333"] }] },
        { type: "AND", reqs: [{ type: "OR", reqs: ["AHS 150", "HEALTH 150"] }, "REC 371"] },
      ],
    },
  ],
};
