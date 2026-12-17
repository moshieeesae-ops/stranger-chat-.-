
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return json({ error: "POST requests only." }, 405);
  }

  try {
    const authHeader = req.headers.get("Authorization");

    if (!authHeader?.startsWith("Bearer ")) {
      return json({ error: "Missing login token." }, 401);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

    const authClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    });

    const { data: userData, error: authError } =
      await authClient.auth.getUser();

    if (authError || !userData.user) {
      return json({ error: "Invalid login. Please sign in again." }, 401);
    }

    const user = userData.user;

    const db = createClient(supabaseUrl, serviceKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });

    const body = await req.json();
    const action = body.action;

    async function isParticipant(roomId: string) {
      const { data, error } = await db
        .from("chat_rooms")
        .select("id")
        .eq("id", roomId)
        .or(`user_one.eq.${user.id},user_two.eq.${user.id}`)
        .maybeSingle();

      return !error && !!data;
    }

    if (action === "create_room") {
      const nickname = String(body.nickname || "").trim().slice(0, 30);

      if (!nickname) {
        return json({ error: "Please enter a nickname." }, 400);
      }

      const { error: profileError } = await db
        .from("chat_users")
        .upsert(
          { id: user.id, nickname },
          { onConflict: "id" }
        );

      if (profileError) throw profileError;

      const { data: room, error: roomError } = await db
        .from("chat_rooms")
        .insert({
          user_one: user.id,
          user_two: null,
          status: "waiting",
        })
        .select("id")
        .single();

      if (roomError) throw roomError;

      const inviteCode = crypto.randomUUID();

      const { error: inviteError } = await db
        .from("chat_invites")
        .insert({
          room_id: room.id,
          created_by: user.id,
          invite_code: inviteCode,
          expires_at: new Date(
            Date.now() + 24 * 60 * 60 * 1000
          ).toISOString(),
        });

      if (inviteError) throw inviteError;

      return json({
        success: true,
        room_id: room.id,
        invite_code: inviteCode,
      });
    }

    if (action === "join_room") {
      const code = String(body.invite_code || "").trim();

      if (!code) {
        return json({ error: "Invite code is required." }, 400);
      }

      const { data: roomId, error } = await db.rpc(
        "join_private_room",
        {
          p_invite_code: code,
          p_user_id: user.id,
        }
      );

      if (error) {
        return json({ error: "This invite is invalid, expired, or already used." }, 400);
      }

      return json({ success: true, room_id: roomId });
    }

    if (action === "get_messages") {
      const roomId = String(body.room_id || "");

      if (!(await isParticipant(roomId))) {
        return json({ error: "You cannot access this room." }, 403);
      }

      const { data, error } = await db
        .from("chat_messages")
        .select("id, room_id, sender_id, content, created_at")
        .eq("room_id", roomId)
        .order("created_at", { ascending: true })
        .limit(200);

      if (error) throw error;

      return json({ success: true, messages: data });
    }

    if (action === "send_message") {
      const roomId = String(body.room_id || "");
      const content = String(body.content || "").trim();

      if (!content || content.length > 2000) {
        return json({ error: "Message must be 1–2000 characters." }, 400);
      }

      if (!(await isParticipant(roomId))) {
        return json({ error: "You cannot send messages in this room." }, 403);
      }

      const { data, error } = await db
        .from("chat_messages")
        .insert({
          room_id: roomId,
          sender_id: user.id,
          content,
        })
        .select()
        .single();

      if (error) throw error;

      return json({ success: true, message: data });
    }

    if (action === "leave_room") {
      const roomId = String(body.room_id || "");

      if (!(await isParticipant(roomId))) {
        return json({ error: "You cannot access this room." }, 403);
      }

      const { error } = await db
        .from("chat_rooms")
        .update({ status: "closed" })
        .eq("id", roomId);

      if (error) throw error;

      return json({ success: true });
    }

    if (action === "report") {
      const roomId = String(body.room_id || "");
      const reason = String(body.reason || "Other").trim().slice(0, 500);

      if (!(await isParticipant(roomId))) {
        return json({ error: "You cannot report this room." }, 403);
      }

      const { error } = await db
        .from("chat_reports")
        .insert({
          room_id: roomId,
          reporter_id: user.id,
          reason,
        });

      if (error) throw error;

      return json({ success: true, message: "Report submitted." });
    }

    return json({ error: "Unknown action." }, 400);

  } catch (error) {
    console.error(error);
    return json({
      error: "Something went wrong. Please try again.",
    }, 500);
  }
});
