// What the Record tab is doing, for the parts of the app that show it (the timeline's growing recording, the top bar).
export const rec = {
  /** a recording runs */
  recording: false,
  /** a stream runs */
  streaming: false,
  /** the recording lands on the timeline here (seconds) when it stops */
  onTimeline: false,
  start: 0,
  /** seconds recorded so far */
  elapsed: 0,
};
