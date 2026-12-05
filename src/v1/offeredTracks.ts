/** The stream and track an offer's m-section carries, from its a=msid line. */
export interface OfferedTrack {
  streamId: string;
  trackId: string;
}

/**
 * Reads an SDP offer's a=msid line in each m-section, keyed by that m-section's a=mid.
 *
 * The gateway keys a call's details by the id of the track it offers, and that id is in the offer's
 * a=msid. The browser's receiver track does not always have it: when an m-section is reused for a
 * later call, the browser keeps the receiver and its track, with the earlier call's id. The mid of
 * the transceiver ontrack reports finds the m-section, and so the id the gateway used.
 */
export function offeredTracksByMid(sdp: string | undefined): Map<string, OfferedTrack> {
  const offered = new Map<string, OfferedTrack>();
  if (!sdp) {
    return offered;
  }
  for (const section of sdp.split(/\r?\n(?=m=)/).slice(1)) {
    const mid = /^a=mid:(\S+)/m.exec(section)?.[1];
    const msid = /^a=msid:(\S+) (\S+)/m.exec(section);
    if (mid !== undefined && msid) {
      offered.set(mid, { streamId: msid[1], trackId: msid[2] });
    }
  }
  return offered;
}
