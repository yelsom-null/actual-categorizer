# actual-categorizer

Keeps Brent's Actual budget (https://fantastic-coati.pikapod.net) sorted automatically.

Each run:
1. Asks the Actual server to run the SimpleFIN bank sync.
2. Categorizes uncategorized transactions with the Statement Planner's rules (`statement-rules.js`). Reimbursed work travel (hotels, flights, rental cars, trip parking, meals on trips) goes to **Work expenses**, which rolls over until the reimbursement comes in.
3. Links transfers between your own accounts (a money-out and a matching money-in on another account within 4 days). The linked copy keeps the bank's ID so the next sync doesn't add it again.
4. Adds Actual rules for categories that don't have one yet, so new transactions are sorted as they arrive.

It never changes a transaction that already has a category, and never stores the password.

## Run
```
ACTUAL_PASSWORD=... ./run.sh            # make the changes
ACTUAL_PASSWORD=... ./run.sh --preview  # change nothing, write proposed-categories.csv
```
A Claude scheduled task runs `./run.sh` nightly. `settings.json` holds the server address and budget Sync ID (not secret).
