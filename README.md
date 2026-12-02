# شهادتي العلمية (Shahadaty)

منصة رقمية لتسجيل وأرشفة الشهادات الأكاديمية والمهنية والتحقق منها بسرعة وأمان.

A digital platform to register, archive and verify academic and professional certificates. Arabic first (RTL).

## Pages

| File | Purpose |
|---|---|
| `index.html` | Home page |
| `verify.html` | Public certificate verification by certificate number |
| `bulk-verify.html` | Verify up to 50 certificate numbers and download a CSV |
| `badge.html` | Verified graduate badge, LinkedIn and WhatsApp share links |
| `certificate.html` | Digital certificate view with QR code |
| `graduate-v2.html` | Graduate portal: login, profile, CV, privacy, notifications |
| `admin.html` | Admin panel |

## Stack

- Static HTML, CSS and JavaScript, no build step.
- Supabase (Auth, Postgres, RPC). Public verification uses the `verify_certificate_details` RPC.
- supabase-js loaded from the jsDelivr CDN.

## Run locally

```
python3 -m http.server 8080
```

Open http://localhost:8080/

## Contributing

- One change per pull request, with a short "Revert" note (revert the PR).
- Pages with inline JavaScript are syntax-checked in CI. Add new pages to that list.
- Do not change database policies or run SQL against production without review.

## Security

- Only the Supabase anon key belongs in the front end. Never commit a service-role key.
- Row Level Security must be enabled on every public table.
- Render user data with `textContent`, not `innerHTML`.

## Links

Facebook: https://www.facebook.com/profile.php?id=61597139840856
