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

## API retries and pagination

Admin poll and expense creation accept the optional `Idempotency-Key` header. Retry with the same key and request body for up to 24 hours to recover the original response. List endpoints accept a `limit` of 1–100 and return `nextCursor` for the next request. Expense list, summary, and export take a `month` in `YYYY-MM` format.
