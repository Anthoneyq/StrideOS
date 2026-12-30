// Shared by strava-oauth-callback and strava-sync-activities.

// Strava moves the API to https://api-v3.strava.com from January 2027. Set
// STRAVA_API_BASE to switch without a code change.
const API_BASE = Deno.env.get('STRAVA_API_BASE') ?? 'https://www.strava.com/api/v3';
const OAUTH_BASE = 'https://www.strava.com/oauth';
const PAGE_SIZE = 100;
const MAX_PAGES = 5;
const DAY_MS = 86_400_000;
const RUN_TYPES = new Set(['Run', 'TrailRun', 'VirtualRun']);

export class StravaError extends Error {
  constructor(public code: string, message: string, public status = 502) {
    super(message);
  }
}

export function requestToken(params: Record<string, string>): Promise<Response> {
  return fetch(`${OAUTH_BASE}/token`, {
    method: 'POST',
    body: new URLSearchParams({
      client_id: Deno.env.get('STRAVA_CLIENT_ID') ?? '',
      client_secret: Deno.env.get('STRAVA_CLIENT_SECRET') ?? '',
      ...params,
    }),
  });
}

export function revokeToken(token: string): Promise<Response> {
  const id = Deno.env.get('STRAVA_CLIENT_ID') ?? '';
  const secret = Deno.env.get('STRAVA_CLIENT_SECRET') ?? '';
  return fetch(`${OAUTH_BASE}/revoke`, {
    method: 'POST',
    headers: { Authorization: `Basic ${btoa(`${id}:${secret}`)}` },
    body: new URLSearchParams({ token }),
  });
}

function workoutType(a: any): string {
  // Strava run labels: 1 = race, 2 = long run, 3 = workout.
  if (a.workout_type === 1) return 'race';
  if (a.workout_type === 2) return 'long';
  if (a.workout_type === 3) return 'other';
  return 'easy';
}

export function toWorkoutRow(a: any, athleteId: string, coachId: string) {
  const start = String(a.start_date_local || a.start_date);
  const indoor = a.trainer === true || (a.sport_type ?? a.type) === 'VirtualRun';
  return {
    athlete_id: athleteId,
    coach_id: coachId,
    workout_date: start.slice(0, 10),
    workout_start_time: a.start_date_local ? start.slice(11, 16) : null,
    workout_type: workoutType(a),
    total_distance_m: a.distance ?? null,
    total_duration_sec: a.moving_time ?? null,
    avg_pace_sec_per_km:
      a.distance && a.moving_time ? a.moving_time / (a.distance / 1000) : null,
    avg_hr_bpm: a.average_heartrate ? Math.round(a.average_heartrate) : null,
    max_hr_bpm: a.max_heartrate ? Math.round(a.max_heartrate) : null,
    athlete_notes: a.name ? String(a.name).slice(0, 1000) : null,
    weather: indoor ? { indoor: true, surface: 'treadmill' } : null,
    source: 'strava',
    source_ref: String(a.id_str ?? a.id),
  };
}

// First sync: the latest 100 activities. Later syncs: everything since a week
// before the last one, so a run uploaded late is still picked up. Runs already
// in the log are left alone, which keeps whatever the coach changed.
export async function importRuns(
  admin: any,
  accessToken: string,
  athlete: { id: string; coach_id: string },
  lastSyncedAt: string | null,
): Promise<number> {
  const startedAt = new Date().toISOString();
  const after = lastSyncedAt
    ? Math.floor((Date.parse(lastSyncedAt) - 7 * DAY_MS) / 1000)
    : null;
  const activities: any[] = [];
  for (let page = 1; page <= (after === null ? 1 : MAX_PAGES); page++) {
    const query = new URLSearchParams({ per_page: String(PAGE_SIZE), page: String(page) });
    if (after !== null) query.set('after', String(after));
    const res = await fetch(`${API_BASE}/athlete/activities?${query}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.status === 401) {
      throw new StravaError('reconnect', 'Strava access has ended. Connect Strava again.', 409);
    }
    if (res.status === 429) {
      throw new StravaError('busy', 'Strava is busy. Try again in 15 minutes.', 503);
    }
    if (!res.ok) {
      throw new StravaError('fetch_failed', 'Strava did not send the runs. Try again soon.');
    }
    const batch = await res.json();
    activities.push(...batch);
    if (batch.length < PAGE_SIZE) break;
  }

  const rows = activities
    .filter((a) => RUN_TYPES.has(a.sport_type) || RUN_TYPES.has(a.type))
    .map((a) => toWorkoutRow(a, athlete.id, athlete.coach_id));

  let imported = 0;
  if (rows.length) {
    const { data, error } = await admin
      .from('workouts')
      .upsert(rows, { onConflict: 'athlete_id,source,source_ref', ignoreDuplicates: true })
      .select('id');
    if (error) {
      console.error('workouts upsert failed', error);
      throw new StravaError('save_failed', 'The runs could not be saved. Try again.', 500);
    }
    imported = data?.length ?? 0;
  }
  await admin.from('athlete_strava').update({ last_synced_at: startedAt }).eq('athlete_id', athlete.id);
  return imported;
}
