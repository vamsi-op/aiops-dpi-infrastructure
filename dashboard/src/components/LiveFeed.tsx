/** Events exactly as the gateway pushes them. Repeated metrics batches fold into one line. */

import { useLive, type ActivityEntry } from '../api/live';
import { formatClock } from '../lib/format';
import { Empty } from './primitives';

interface FoldedEntry extends ActivityEntry {
  times: number;
}

function fold(entries: ActivityEntry[]): FoldedEntry[] {
  const folded: FoldedEntry[] = [];
  for (const entry of entries) {
    const previous = folded.at(-1);
    if (previous?.topic === 'metrics' && entry.topic === 'metrics') previous.times += 1;
    else folded.push({ ...entry, times: 1 });
  }
  return folded;
}

export function LiveFeed() {
  const live = useLive();
  const entries = fold(live.activity);

  return (
    <section className="panel" aria-labelledby="feed-title">
      <div className="panel__head">
        <h2 id="feed-title">Live events</h2>
      </div>
      {entries.length === 0 ? (
        <Empty>
          {live.state === 'open'
            ? 'Connected and waiting. Events appear here the moment a service publishes one.'
            : 'Not connected to the event stream.'}
        </Empty>
      ) : (
        <div className="activity" tabIndex={0} role="group" aria-label="Live events, newest first">
          {entries.map((entry) => (
            <div key={entry.id} className="activity__item">
              <span className="activity__time">{formatClock(entry.at)}</span>
              <div>
                <div className="activity__label">{entry.label}</div>
                <div className="activity__detail">
                  {entry.detail}
                  {entry.times > 1 && `, ${entry.times} batches`}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
