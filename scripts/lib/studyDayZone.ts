import { utcToZonedParts, weekdayOf } from '../../src/lib/planning/studyWeek'

/**
 * For a check that needs TODAY to be a study day with time before and after now: a fixed-offset zone where it is between 01:00 and 21:00 on a day
 * other than Sunday (the self-study paper day). Mid-morning is preferred. Use it only where that is the behaviour under test.
 */
export function studyDayZone(now = new Date()) {
  const utc = now.getUTCHours()
  for (const hour of [10, 11, 9, 12, 8, 13, 14, 7, 15, 6, 16, 5, 17, 4, 18, 3, 19, 2, 20, 1]) {
    for (let offset = -12; offset <= 14; offset++) {
      if (((utc + offset) % 24 + 24) % 24 !== hour) continue
      const zone = offset === 0 ? 'Etc/GMT' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`
      if (weekdayOf(utcToZonedParts(now, zone).date) !== 0) return zone
    }
  }
  throw new Error('No zone is inside a study day right now; run again in an hour.')
}

/** The opposite case: a fixed-offset zone where it is a Sunday between 01:00 and 21:00 right now, or null when no zone is (about 85 hours a week have one). */
export function sundayZone(now = new Date()) {
  const utc = now.getUTCHours()
  for (const hour of [10, 11, 9, 12, 8, 13, 14, 7, 15, 6, 16, 5, 17, 4, 18, 3, 19, 2, 20, 1]) {
    for (let offset = -12; offset <= 14; offset++) {
      if (((utc + offset) % 24 + 24) % 24 !== hour) continue
      const zone = offset === 0 ? 'Etc/GMT' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`
      if (weekdayOf(utcToZonedParts(now, zone).date) === 0) return zone
    }
  }
  return null
}

/**
 * The weekday control for checks that close a week early: a zone where it is Monday to Wednesday between 01:00 and 21:00, or null. Closing early on a Thursday or
 * later leaves a next week of one or two days (or only the Sunday paper), which is the planner's week model and not what those checks are about.
 */
export function weekdayControlZone(now = new Date()) {
  for (let offset = -12; offset <= 14; offset++) {
    const zone = offset === 0 ? 'Etc/GMT' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`
    const p = utcToZonedParts(now, zone), hour = Number(p.time.slice(0, 2))
    if ([1, 2, 3].includes(weekdayOf(p.date)) && hour >= 1 && hour <= 21) return zone
  }
  return null
}

/** A fixed-offset zone where it is Saturday between 01:00 and 21:00 right now, or null (only about 38 hours of the week have one: Friday 11:00 UTC to Sunday 11:00 UTC). */
export function saturdayZone(now = new Date()) {
  for (let offset = -12; offset <= 14; offset++) {
    const zone = offset === 0 ? 'Etc/GMT' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`
    const p = utcToZonedParts(now, zone), hour = Number(p.time.slice(0, 2))
    if (weekdayOf(p.date) === 6 && hour >= 1 && hour <= 21) return zone
  }
  return null
}
