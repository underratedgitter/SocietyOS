# Society modules

This guide covers the community modules that sit alongside gate access, plus the
API conventions they share. Polls and expenses are the two modules with their
own resident-facing surfaces; announcements, maintenance, amenities, dues and
payments follow the same admin and resident navigation.

## Polls

Open **Polls** from the admin dashboard. Enter a question and 2–10 distinct options. Choose single or multiple choice, set the opening and closing times, and select the audience. The form uses your browser's local time. The audience may be the whole society, one building, or owners only.

Each flat gets one ballot per poll. A resident assigned to several flats votes once for each. The flat the resident selects determines eligibility. A building poll requires an active flat assignment in that building. An owners-only poll requires an active owner assignment for the selected flat. Any resident of the flat can change the flat's selections while voting is open, and the latest vote replaces the earlier one. Ballots cast before per-flat voting were assigned to a flat by migration; where housemates had both voted, the extra ballots stay unassigned and still count in the results.

Admins can see aggregate counts at any time. Eligible residents can see them when voting closes, or during voting if **Show live results to residents** is enabled. In a multiple-choice poll, one ballot can count toward several options. Use **Refresh polls** to fetch the latest counts. On mobile, open **Notices** and choose **View polls and finances** to read polls and published results.

Use **Close poll** to end voting early. **Delete poll** removes the poll and its ballots. Creation, early close, and deletion are recorded in the audit log.

## Expenses

Open **Expenses** from the admin dashboard. Record the category, expense date, vendor, and INR amount. You can add notes and a receipt reference as text, including a URL. Category names are visible to residents. Use the same spelling and capitalization for entries you want grouped together. Recorded expenses take effect immediately, and each entry is audited.

Choose a reporting month to see the expense ledger, category totals, maintenance income, and net balance. Maintenance income is the sum of paid invoice amounts whose payment dates fall in the reporting month in the society's timezone. Net balance subtracts recorded expenses from maintenance income. Expense dates are calendar dates. Amounts are stored in integer paise.

**Export CSV** downloads the selected month's ledger, with the amount column in paise. Residents can use **Expenses** on the web or **View polls and finances** under **Notices** on mobile to see monthly totals and category breakdowns.

## Onboarding import

Open **Import** from the admin dashboard to add buildings, flats and residents from a spreadsheet. Download the CSV template, fill it in, and upload it. The preview lists every row error and warning and what would be created or already exists. Nothing changes until you choose **Confirm import**, which is disabled while the file has errors.

Columns: `building` and `flat` are required. `floor`, `resident_name`, `phone`, `email` and `relationship` (`OWNER`, `TENANT` or `FAMILY`, default `FAMILY`) are optional. A resident row needs both a name and an email, and one email can appear on only one flat. Flat numbers follow the *Add flat* rules. `floor` is checked but not stored, because flats have no floor field. A file is UTF-8, at most 64 KiB and 500 rows; import a larger society in batches.

Importing the same file again creates nothing new. Buildings and flats match existing ones by name and number, ignoring case. Residents match by email. A resident who already has a membership in the society is left unchanged, and the preview warns when that membership was rejected or disabled. An email that belongs to a guard, an administrator or a platform administrator is an error. An account that exists in another society is reused as it is: its name and phone are not overwritten. A phone number that another account or an earlier row already uses is not saved, with a warning.

Imported residents are pending registrations, as if each had registered for the flat in their row. Approve them in **Residents** to link the flat. The import sends no email or SMS and sets no password, so an imported account cannot sign in until a password is set by a later invite or reset step. Leave anyone who must sign in today out of the CSV and add them with **Add resident** instead: once an email has been imported, neither **Add resident** nor self-registration can give it a password. The commit runs in one transaction and writes an audit entry (`SOCIETY_IMPORT_COMMITTED`) holding counts only, never names, emails or phone numbers.

Cells shown back in the preview are neutralised: a value that a spreadsheet would run as a formula gets a leading apostrophe, so the preview and a copy of it are safe to open in Excel or Sheets. The values stored are the ones you uploaded. Error messages never repeat a cell.

The API takes the file as JSON, `POST /societies/:societyId/import/preview` and `.../import/commit` with `{ "csv": "<text>" }`, for society administrators only. Both run the same checks, and commit repeats them under a per-society lock.

## API retries and pagination

Admin poll and expense creation accept the optional `Idempotency-Key` header. Retry with the same key and request body for up to 24 hours to recover the original response. List endpoints accept a `limit` of 1–100 and return `nextCursor` for the next request. Expense list, summary, and export take a `month` in `YYYY-MM` format.
