import axios from 'axios';
import { Client } from 'discord.js';
import { League, Submission } from '../types';
import { Storage } from '../utils/storage';
import { NotificationTemplates } from './notification-templates';

const LASTFM_API_URL = 'https://ws.audioscrobbler.com/2.0/';
const MAX_TRIVIA_LENGTH = 1000;
const POST_HOUR_EASTERN = 9;

export interface SongTrivia {
  text: string;
  source: 'Last.fm';
}

/**
 * Get the YYYY-MM-DD date in Eastern Time for a timestamp
 */
export function easternDate(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
}

function easternHour(timestamp: number): number {
  return Number(new Date(timestamp).toLocaleString('en-US', {
    timeZone: 'America/New_York',
    hour: 'numeric',
    hourCycle: 'h23'
  }));
}

/**
 * Strip Spotify-style suffixes ("- Remastered 2011", "(feat. X)") that break lookups
 */
function cleanTitle(title: string): string {
  return title.replace(/\s+-\s+.*$/, '').replace(/\s*[([].*?[)\]]/g, '').trim() || title;
}

function sanitizeLastFmSummary(summary: string): string {
  let text = summary;
  let previous: string;
  do {
    previous = text;
    text = text
      .replace(/<a [^>]*>Read more on Last\.fm<\/a>\.?/i, '')
      .replace(/<[^>]+>/g, '');
  } while (text !== previous);
  return text.trim();
}

export class TriviaService {
  /**
   * Look up a piece of trivia for a song: the Last.fm wiki summary when one exists.
   */
  static async getTrivia(songTitle: string, artist: string): Promise<SongTrivia | null> {
    return this.getLastFmTrivia(cleanTitle(songTitle), artist);
  }

  private static async getLastFmTrivia(title: string, artist: string): Promise<SongTrivia | null> {
    const apiKey = process.env.LASTFM_API_KEY;
    if (!apiKey) return null;

    try {
      const response = await axios.get(LASTFM_API_URL, {
        params: { method: 'track.getInfo', api_key: apiKey, artist, track: title, autocorrect: 1, format: 'json' },
        timeout: 10000
      });

      const summary: string | undefined = response.data?.track?.wiki?.summary;
      if (!summary) return null;

      // Summaries end with a "Read more on Last.fm" link; drop it and any other markup
      const text = sanitizeLastFmSummary(summary);
      if (!text) return null;

      return { text: text.length > MAX_TRIVIA_LENGTH ? text.slice(0, MAX_TRIVIA_LENGTH - 3) + '...' : text, source: 'Last.fm' };
    } catch (error) {
      console.error(`[Trivia] Last.fm lookup failed for "${title}" by ${artist}:`, error);
      return null;
    }
  }

  /**
   * True when the bot posts nothing else to the channel today: no round started
   * and no theme, submission, or voting deadline (deadlines fire at noon Eastern).
   */
  static isQuietDay(league: League, now: number): boolean {
    const round = league.rounds[league.currentRound - 1];
    if (!round) return true;

    const today = easternDate(now);
    const eventDates = [round.startedAt, round.themeSubmissionDeadline, round.submissionDeadline, round.votingDeadline];
    return !eventDates.some(date => date && easternDate(new Date(date).getTime()) === today);
  }

  /**
   * Post one piece of trivia about a song from the most recently completed round,
   * once per day after 9am Eastern, on days with no other channel prompt.
   */
  static async postDailyTrivia(client: Client, league: League, now: number = Date.now()): Promise<void> {
    const today = easternDate(now);
    if (easternHour(now) < POST_HOUR_EASTERN || league.trivia?.lastRunDate === today) return;

    const round = [...league.rounds].reverse().find(r => r.status === 'completed');
    const used = league.trivia?.roundNumber === round?.roundNumber ? league.trivia!.usedSubmissionIndices : [];
    const newlyUsed: number[] = [];
    let posted: { submission: Submission; trivia: SongTrivia } | null = null;

    if (round && this.isQuietDay(league, now)) {
      const order = round.shuffledOrder ?? round.submissions.map((_, i) => i);
      for (const index of order.filter(i => !used.includes(i))) {
        const submission = round.submissions[index];
        if (!submission) continue;

        const trivia = await this.getTrivia(submission.songTitle, submission.artist);
        newlyUsed.push(index);
        if (trivia) {
          posted = { submission, trivia };
          break;
        }
      }
    }

    if (posted && round) {
      try {
        const channel = await client.channels.fetch(league.channelId);
        if (channel && channel.isTextBased() && !channel.isDMBased()) {
          await channel.send({ embeds: [NotificationTemplates.dailyTrivia(round, posted.submission, posted.trivia)] });
          console.log(`[Trivia] Posted trivia for "${posted.submission.songTitle}" in ${league.name}`);
        }
      } catch (error) {
        console.error(`[Trivia] Failed to post trivia for ${league.name}:`, error);
      }
    }

    const triviaState = {
      roundNumber: round?.roundNumber ?? 0,
      usedSubmissionIndices: [...used, ...newlyUsed],
      lastRunDate: today
    };

    // Update the caller's copy too, since the scheduler may save it again after this
    league.trivia = triviaState;

    // Re-read under the guild lock so the network calls above don't clobber newer changes
    await Storage.atomicUpdate(league.guildId, latest => {
      latest.trivia = triviaState;
      return latest;
    });
  }
}
