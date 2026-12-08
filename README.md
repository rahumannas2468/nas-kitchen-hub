# NAS Kitchen Hub — Server edition (v1)

மொழி: தமிழ் / English below.

## இது என்ன
முன்மாதிரியில் (ஒரே HTML கோப்பு, உலாவியில் தரவு) இருந்த அதே திரைகள் — இப்போது தரவு **ஹோட்டல் server-ல் (SQLite)**:
- உண்மையான உள்நுழைவு: scrypt கடவுச்சொல், HttpOnly session cookie, 5 தவறான முயற்சிக்குப் பின் 15 நிமிடப் பூட்டு. Demo கணக்குகள் இல்லை.
- பயனர்களை Admin மட்டும் உருவாக்கலாம் / செயலிழக்கச் செய்யலாம் / கடவுச்சொல் மாற்றலாம்.
- **ஒவ்வொரு மாற்றமும் server-ல் பங்குப்படி சோதிக்கப்படும்** (Chef VAT/விலை மாற்ற முடியாது; தன் பில்/எண்ணிக்கையைத் தானே அங்கீகரிக்க முடியாது; இருப்பு நகர்வுகள் append-only; பதிவுகள் நீக்கப்படாது).
- Audit log server-ல் — பயனர் பெயர் session-லிருந்து (போலியாக மாற்ற முடியாது).
- பல சாதனங்கள் ஒரே நேரத்தில்: ஒவ்வொரு 8 வினாடிக்கும் மற்றவர்களின் மாற்றங்கள் தானாக வரும்; ஒரே பதிவை இருவர் மாற்றினால் 409 — திரை புதுப்பிக்கப்பட்டு மீண்டும் செய்யச் சொல்லும்.
- ID-கள் (O01, INV01…) server வழங்குகிறது — இரட்டிப்பு இல்லை.
- பில் கோப்புகள் server folder-ல் (`KC_FILES_DIR`).
- முதல் தொடக்கத்தில் Excel தரவு (66 மூலப்பொருள், 19 உணவு, 65 காபி பொருள்) மட்டும் — மாதிரி வாடிக்கையாளர்/ஆர்டர்கள் இல்லை.

## இயக்குவது
Node.js 22.13 அல்லது புதியது. npm சார்புகள் இல்லை.
```
KC_DATA_DIR=/data/kitchen KC_ADMIN_USERNAME=admin KC_ADMIN_PASSWORD='strong-password' node server.js
```
பிறகு http://localhost:8080 → admin உள்நுழைவு → Users → Accountant, Chef கணக்குகள்.
அல்லது: `node scripts/create-user.js chef1 chef "Chef Ravi"`.

- காப்பு: `node scripts/backup.js` (database + பில் கோப்புகள், `KC_BACKUP_DIR`). தினமும் இயக்கவும் (cron / Railway cron).
- மீட்பு (server நிறுத்திய பின்): `node scripts/restore.js <backup folder>`.
- சோதனைகள்: `node tests/server.test.js` (25 API சோதனைகள்); `tests/e2e.py` (Playwright, உலாவி வழியாக).

## Hosting (ஒப்புதலுக்குப் பின் மட்டும்)
- Railway: புதிய service அல்லது OPS-க்குள் இணைப்பு; volume-ஐ `KC_DATA_DIR`-ல் mount; `KC_SECURE_COOKIE=1`; HTTPS டொமைன் (எ.கா. kitchen.hotelnas.com.sa).
- Shared hosting (HostGator) பொருந்தாது — Node + SQLite நிலையாக இயங்க வேண்டும்.

## தெரிந்த வரம்புகள்
- வாசிப்பு அனுமதி இன்னும் பங்கு வாரியாகப் பிரிக்கப்படவில்லை: உள்நுழைந்த எல்லாப் பயனர்களும் சமையலறைத் தரவை வாசிக்க முடியும் (திரைகள் பங்குப்படி மறைக்கின்றன; எழுதுதல் server-ல் தடுக்கப்படுகிறது).
- எதிர்கால version migration-கள் server-side script ஆக எழுதப்பட வேண்டும்.
- OPS-உடன் இணைப்பு: GitHub அணுகல் கிடைத்ததும் — அதே stack (node:http, node:sqlite, kc_* அட்டவணைகள்).

---

## English summary
Same screens as the prototype, data on the server (SQLite). Real sign-in (scrypt, HttpOnly cookie, lockout), admin-managed users, server-side permission checks on every write (role rules, no self-approval, append-only stock, no deletes), server-stamped audit log, multi-device sync with conflict detection (409), server-issued IDs, invoice files on disk.
Run: `KC_DATA_DIR=… KC_ADMIN_USERNAME=… KC_ADMIN_PASSWORD=… node server.js` (Node ≥ 22.13, no npm dependencies). Backup `scripts/backup.js`, restore `scripts/restore.js`, tests `tests/server.test.js`.
Not deployed anywhere — deployment only after the hotel's approval.
