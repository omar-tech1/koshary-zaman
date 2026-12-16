/* إعدادات لوحة التحكم — مشروع كشري زمان على Supabase.
   Settings → API في لوحة Supabase:
     Project URL      → SUPABASE_URL
     anon public key  → SUPABASE_ANON_KEY   (مفتاح عام، عادي يبقى في الملف)
   مفتاح service_role مبيتحطش هنا أبدًا — ده في Vercel environment variables بس. */
window.KZ_CONFIG = {
  SUPABASE_URL: "https://uclfmynaikfwrlaodjel.supabase.co",
  SUPABASE_ANON_KEY:
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InVjbGZteW5haWtmd3JsYW9kamVsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTc0NTY2NTgsImV4cCI6MjExMzAzMjY1OH0.pH9bcYJHXHwfGNtwK7bknTAInvQEHFrcPl0gr3kRYYw",
  BUCKET: "photos",
  POLL_MS: 20000
};
