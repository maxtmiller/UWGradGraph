# Architecture

UWGradGraph is a Next.js App Router app that lets University of Waterloo students explore prerequisites as a graph, plan their terms and check progress against degree requirements.

## Commands

```bash
npm run dev              # Dev server at http://localhost:3000
npm run build            # Production build
npm run lint             # ESLint
npx tsc --noEmit         # Type check
npm run refresh-courses  # Regenerate course and program data
npm run refresh-scaffold # Regenerate only data/generated/*
```

There are no automated tests.

## State (`lib/store.ts`)

One Zustand store holds all app state.

- **Saved in the browser:** completed and planned courses, the term plan, the selected faculty, major and sub-major, filters and theme.
- **Not saved:** the selected node, highlights, active tab, pan and zoom, search, and Explore mode's pinned courses.

Main queries:

- `getMajorCourses()`: courses for the active major
- `getFilteredCourses()`: the same, after the subject, level, tier, roadmap and Explore filters
- `getCourseStatus(code)`: `completed`, `planned`, `available` or `locked`
- `checkAntireqs()`: conflicting antirequisites

`StoreHydration` loads saved state after mount to avoid server rendering mismatches.

## Graph (`lib/graph.ts`)

Courses are placed in layers by their longest prerequisite chain. Edges are Bezier curves coloured by status.

## Requirements

- `lib/requisites.ts` checks prerequisites, which are nested `AND`/`OR` groups of course codes.
- `lib/audit.ts` assigns courses to degree requirements with maximum bipartite matching, so a course isn't used up by a slot that another course could fill. Groups marked `canDoubleCount` don't use up a course.

## Data

| Path | Contents |
|---|---|
| `data/raw_courses.ts` | Generated course list |
| `data/generated/` | Generated faculties, majors, requirements and term plans |
| `data/manual/` | Hand-written majors, requirements and term plans, merged with the generated ones |
| `data/overrides/` | Units and prerequisites the refresh script can't work out |
| `data/courses.ts` | Builds the course map the app uses, including which courses each one unlocks |
| `data/majors.ts` | Merges the generated and manual majors |

Don't edit the generated files by hand. A scheduled workflow refreshes them each term and opens a pull request. See [COURSE_REFRESH.md](COURSE_REFRESH.md).

## Interface

`app/page.tsx` switches between the Graph, Explore, Planner, Progress, Ask AI and Help tabs.

- **Explore** pins up to 5 courses from the whole catalogue. Filters never hide pinned courses.
- **Share links** (`lib/share.ts`) include the selected program, completed and planned courses, and the term plan. `ShareLinkLoader` imports them from `#share=`.
- **Ask AI** uses `app/api/chat/route.ts`, which `proxy.ts` rate limits through Upstash Redis.

`ThemeApplier` switches between light and dark by setting `data-theme`, which the CSS variables in `app/globals.css` respond to. Course codes use DM Mono and headings use Syne.

## Known limitations

- The requirement parser in `scripts/refresh-courses.ts` is based on regular expressions, so review prerequisite changes after each refresh.
- Corequisites are stored as prerequisites.
- Search checks whether a course is visible with `getMajorCourses()`, so it ignores the active filters.
- The Help page has fixed layout assumptions on narrow screens.
