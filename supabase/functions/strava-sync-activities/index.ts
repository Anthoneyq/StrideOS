// STRIDE OS · strava-sync-activities
// Body: { athlete_id, action?: 'sync' | 'disconnect' }
// Returns { imported } or { disconnected: true }.
// The caller must be the athlete's coach or the linked athlete.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7';
import { corsHeaders, handleCorsPreflight } from '../_shared/cors.ts';
import { importRuns, requestToken, revokeToken, StravaError } from '../_shared/strava.ts';

const admin = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

Deno.serve(async (req) => {
  const preflight = handleCorsPreflight(req);
  if (preflight) return preflight;

  try {
    const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer /, '');
    const { data: auth } = jwt ? await admin.auth.getUser(jwt) : { data: { user: null } };
    if (!auth?.user) return json({ error: 'not signed in' }, 401);

    const body = await req.json().catch(() => ({}));
    const athleteId = body?.athlete_id;
    if (!athleteId) return json({ error: 'athlete_id required' }, 400);

    const { data: athlete } = await admin
      .from('athletes')
      .select('id, coach_id, athlete_user_id')
      .eq('id', athleteId)
      .maybeSingle();
    if (!athlete) return json({ error: 'athlete not found' }, 404);
    if (athlete.coach_id !== auth.user.id && athlete.athlete_user_id !== auth.user.id) {
      return json({ error: 'not authorized for this athlete' }, 403);
    }

    const { data: strava } = await admin
      .from('athlete_strava')
      .select('*')
      .eq('athlete_id', athleteId)
      .maybeSingle();
    if (!strava) return json({ error: 'Strava is not connected for this athlete.' }, 400);

    if (body.action === 'disconnect') {
      const res = await revokeToken(strava.refresh_token);
      if (!res.ok) {
        console.error('Strava revoke failed', res.status);
        return json({ error: 'Strava did not confirm the disconnect. Try again.' }, 502);
      }
      const { error } = await admin.from('athlete_strava').delete().eq('athlete_id', athleteId);
      if (error) throw error;
      return json({ disconnected: true });
    }

    try {
      const accessToken = await freshAccessToken(strava);
      return json({ imported: await importRuns(admin, accessToken, athlete, strava.last_synced_at) });
    } catch (err) {
      if (!(err instanceof StravaError)) throw err;
      // The athlete removed StrideOS inside Strava: show Connect again.
      if (err.code === 'reconnect') {
        await admin.from('athlete_strava').delete()
          .eq('athlete_id', athleteId).eq('refresh_token', strava.refresh_token);
      }
      return json({ error: err.message, code: err.code }, err.status);
    }
  } catch (err) {
    console.error('strava-sync-activities error', err);
    return json({ error: 'Strava sync failed. Try again.' }, 500);
  }
});

async function freshAccessToken(strava: any): Promise<string> {
  if (Date.parse(strava.expires_at) - Date.now() > 60_000) return strava.access_token;
  const res = await requestToken({ grant_type: 'refresh_token', refresh_token: strava.refresh_token });
  if (!res.ok) {
    // Each refresh token works once. If a second sync just used it, the new
    // access token is already saved.
    const { data: current } = await admin
      .from('athlete_strava')
      .select('access_token, refresh_token')
      .eq('athlete_id', strava.athlete_id)
      .maybeSingle();
    if (current && current.refresh_token !== strava.refresh_token) return current.access_token;
    // Only a rejected refresh token means the athlete ended access. Any other
    // failure (our client ID or secret, an outage) keeps the connection.
    const reason = await res.text();
    if (res.status === 400 && /RefreshToken/i.test(reason)) {
      throw new StravaError('reconnect', 'Strava access has ended. Connect Strava again.', 409);
    }
    console.error('Strava refresh failed', res.status);
    throw new StravaError('refresh_failed', 'Strava did not respond properly. Try again soon.');
  }
  const tokens = await res.json();
  const { error } = await admin
    .from('athlete_strava')
    .update({
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_at: new Date(tokens.expires_at * 1000).toISOString(),
    })
    .eq('athlete_id', strava.athlete_id);
  if (error) throw error;
  return tokens.access_token;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}
