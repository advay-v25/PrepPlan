import { TrendingDown, TrendingUp } from 'lucide-react'
import { weekdayName } from '../../lib/planning/weekday'
import type { PlanImpact } from '../../lib/onboarding/planImpact'

export type { PlanImpact }

/** Whether an impact is worth stopping for, or the edit changes nothing this matters for. */
export function isNotable(impact: PlanImpact | null | undefined): impact is PlanImpact {
  return !!impact && Array.isArray(impact.overflowDays) && (impact.cycleChanged || impact.capacityDeltaMinutes !== 0 || impact.overflowDays.length > 0 || !!impact.afterExam || !!impact.overSitting)
}

const SHOWN = 6
/** Every affected session by name; a long list keeps its first few in view and the rest one click away, so the choice below stays reachable. */
function Named({ sessions }: { sessions: string[] }) {
  const items = (list: string[]) => <ul className="fine-print">{list.map((s, i) => <li key={i}>{s}</li>)}</ul>
  return sessions.length <= SHOWN ? items(sessions) : <>{items(sessions.slice(0, SHOWN))}<details><summary className="fine-print">Show the other {sessions.length - SHOWN}</summary>{items(sessions.slice(SHOWN))}</details></>
}

/** The effect of a setup change on the days ahead. `saved` false: it is a preview and nothing has been written. */
export function PlanImpactSummary({ impact, saved }: { impact: PlanImpact; saved: boolean }) {
  const later = saved ? 'Nothing has moved.' : 'Saving moves nothing.'
  return (
    <>
      {impact.cycleChanged && (
        <div className="ob-impact-row">
          <strong>Your study week {saved ? 'moves' : 'would move'}</strong>
          <p className="fine-print">
            {impact.before.start} → {impact.before.end} (paper {weekdayName(impact.before.paperDay)}) becomes{' '}
            {impact.after.start} → {impact.after.end} (paper {weekdayName(impact.after.paperDay)})
          </p>
        </div>
      )}
      {impact.capacityDeltaMinutes !== 0 && (
        <div className="ob-impact-row">
          {impact.capacityDeltaMinutes > 0 ? <TrendingUp size={17} aria-hidden /> : <TrendingDown size={17} aria-hidden />}
          <span>
            <strong>{impact.capacityDeltaMinutes > 0 ? 'More' : 'Less'} study time ahead</strong>
            <p className="fine-print">About {Math.abs(Math.round(impact.capacityDeltaMinutes))} minutes {impact.capacityDeltaMinutes > 0 ? 'more' : 'less'} before this week’s paper</p>
          </span>
        </div>
      )}
      {impact.overflowDays.length > 0 && (
        <div className="ob-impact-row ob-impact-row--warn">
          <strong>{impact.overflowDays.length} day{impact.overflowDays.length === 1 ? '' : 's'} {saved ? 'no longer' : 'would no longer'} fit{saved && impact.overflowDays.length === 1 ? 's' : ''} what is planned</strong>
          <ul className="fine-print">
            {impact.overflowDays.map(d => (
              <li key={d.date}>{d.date}: {d.scheduledMinutes} min planned, {d.newCapacityMinutes} min available{d.sessions?.length ? <> · {d.sessions.join('; ')}</> : null}</li>
            ))}
          </ul>
          <p className="fine-print">{later} {saved ? 'Open' : 'After saving, open'} Calendar to trim these days.</p>
        </div>
      )}
      {impact.overSitting && (
        <div className="ob-impact-row ob-impact-row--warn">
          <strong>{impact.overSitting.sessions.length} accepted session{impact.overSitting.sessions.length === 1 ? ' is' : 's are'} longer than {impact.overSitting.limit} minutes</strong>
          <Named sessions={impact.overSitting.sessions} />
          <p className="fine-print">{later} The new limit applies to the next plan; split or keep these in Calendar.</p>
        </div>
      )}
      {impact.afterExam && (
        <div className="ob-impact-row ob-impact-row--warn">
          <strong>{impact.afterExam.count} session{impact.afterExam.count === 1 ? ' is' : 's are'} dated on or after {saved ? 'your' : 'the new'} exam date ({impact.afterExam.examDate})</strong>
          <Named sessions={impact.afterExam.sessions} />
          <p className="fine-print">{later} Nothing is squeezed into the days before it. Choose in Calendar what still matters.</p>
        </div>
      )}
    </>
  )
}
