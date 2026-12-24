export interface LiveStream {
  id: string;
  name: string;
  /** the live video's YouTube id */
  video: string;
  /** the channel's picture */
  logo: string;
}
export function parseLive(html: string): { video: string; logo: string } | null;
export function liveStreams(fetchFn?: typeof fetch): Promise<LiveStream[]>;
