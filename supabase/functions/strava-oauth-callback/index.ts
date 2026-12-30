// STRIDE OS · strava-oauth-callback
//
//   1. The app calls begin_strava_link(athlete) and sends the person to Strava
//      with the one-time token it returns as `state`.
//   2. Strava sends them back here (GET) with ?code&state&scope. Nothing is
//      saved: we pass the values to the app in the URL fragment, which never
//      reaches a server log.
//   3. The signed-in app POSTs { code, state, scope } with its session. Only
//      the person who started the connection can finish it, once, within 10
//      minutes. The athlete comes from the stored token, never from the URL.
//
// Secrets: STRAVA_CLIENT_ID, STRAVA_CLIENT_SECRET, APP_BASE_URL.
// Deployed with verify_jwt = false because Strava's redirect carries no
// session. The POST checks the session itself.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7';
import { corsHeaders, handleCorsPreflight } from '../_shared/cors.ts';
import { importRuns, requestToken, StravaError } from '../_shared/strava.ts';

const admin = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

Deno.serve(async (req) => {
  const preflight = handleCorsPreflight(req);
  if (preflight) return preflight;
  if (req.method === 'GET') return sendBackToApp(new URL(req.url));
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);
  try {
    return await finishConnection(req);
  } catch (err) {
    console.error('strava-oauth-callback error', err);
    return json({ error: 'Strava could not be connected. Try again.' }, 500);
  }
});

function sendBackToApp(url: URL): Response {
  const appUrl = Deno.env.get('APP_BASE_URL') ?? 'https://strideos.thecoachlab.app';
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (url.searchParams.get('error') || !code || !state) {
    return Response.redirect(`${appUrl}/?strava=denied`, 302);
  }
  const values = new URLSearchParams({
    strava_code: code,
    strava_state: state,
    strava_scope: url.searchParams.get('scope') ?? '',
  });
  return Response.redirect(`${appUrl}/#${values}`, 302);
}

async function finishConnection(req: Request): Promise<Response> {
  const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer /, '');
  const { data: auth } = jwt ? await admin.auth.getUser(jwt) : { data: { user: null } };
  if (!auth?.user) return json({ error: 'Sign in, then connect Strava again.' }, 401);

  const body = await req.json().catch(() => ({}));
  if (!body?.code || !body?.state) return json({ error: 'missing code or state' }, 400);

  const { data: links, error: linkErr } = await admin.rpc('consume_strava_link', {
    link_token: String(body.state),
    user_id: auth.user.id,
  });
  if (linkErr) throw linkErr;
  const link = links?.[0];
  if (!link) {
    return json({ error: 'This Strava link expired or was already used. Connect again.' }, 403);
  }

  const tokenRes = await requestToken({ grant_type: 'authorization_code', code: String(body.code) });
  if (!tokenRes.ok) {
    console.error('Strava token exchange failed', tokenRes.status);
    return json({ error: 'Strava did not accept the connection. Try again.' }, 502);
  }
  const tokens = await tokenRes.json();
  const scope = String(tokens.scope ?? body.scope ?? '');
  if (!/\bactivity:read/.test(scope)) {
    return json({ error: 'Strava needs permission to share activities. Connect again and leave that box ticked.' }, 400);
  }

  const { error: saveErr } = await admin.from('athlete_strava').upsert(
    {
      athlete_id: link.athlete_id,
      strava_athlete_id: tokens.athlete?.id,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_at: new Date(tokens.expires_at * 1000).toISOString(),
      scope,
      last_synced_at: null,
    },
    { onConflict: 'athlete_id' },
  );
  if (saveErr) {
    if (saveErr.code === '23505') {
      return json({ error: 'That Strava account is already connected to another athlete.' }, 409);
    }
    throw saveErr;
  }

  // Connected either way. A failed first import can be retried with Sync now.
  try {
    const imported = await importRuns(
      admin,
      tokens.access_token,
      { id: link.athlete_id, coach_id: link.coach_id },
      null,
    );
    return json({ athlete_id: link.athlete_id, imported });
  } catch (err) {
    if (!(err instanceof StravaError)) throw err;
    return json({ athlete_id: link.athlete_id, imported: null, warning: err.message });
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}
