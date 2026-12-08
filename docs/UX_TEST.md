# Usability test records (SPEC §5.4)

> The first guard session is recorded in Phase 3. Admin sessions start once Phase 2 is done.

## Pass criteria

- **Guards:** at least 5 real guards with different reading levels, on a low-end Android phone. Without help, each must clock in, tick a patrol, read their pay and find SOS within 2 minutes.
- **Admins:** a person with basic computer skills, without help, must add a site, add a guard with a salary, and schedule a week of shifts in under 10 minutes.

## Sessions

| Date | Phase | Tester (anonymised) | Reading level | Phone | Task | Time | Passed? | What confused them | Fix |
| ---- | ----- | ------------------- | ------------- | ----- | ---- | ---- | ------- | ------------------ | --- |
|      |       |                     |               |       |      |      |         |                    |     |

## Phase 3 guard session — how to run it (founder)

**You need:** the low-end Android phone with the **pilot** APK installed (RUNBOOK §2.2), the API online, 5 guards, a site drawn around where you test, and a shift for each guard starting within the hour. Do not help unless a guard is stuck for over 1 minute (write down where).

Before each guard: admin → their profile → **Send the app → Make a code**. Hand them the phone after a fresh install (or **Unlink phone** first).

| #   | Task (say only this)                                                                      | Watch for                                                                                        | Target  |
| --- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------- |
| 1   | "Set up the app with this code."                                                          | Finds their language? Understands the photo consent? PIN typed twice?                            | < 3 min |
| 2   | "Start work."                                                                             | Finds the big button? Waits for GPS? Follows the face steps (look straight, then the challenge)? | < 2 min |
| 3   | "Where do you work tomorrow?"                                                             | Finds **My Shifts**                                                                              | < 1 min |
| 4   | "You need help. Call your boss."                                                          | Finds **Help**                                                                                   | < 1 min |
| 5   | Put the phone in **airplane mode**. "Finish work."                                        | Understands "Saved on your phone. It will send when there is signal."                            | < 2 min |
| 6   | Airplane mode off. "Did it send?"                                                         | Sees "All sent ✓"                                                                                | < 1 min |
| 7   | "You are in danger. What do you do?" (tell them it is a test; an SOS will really be sent) | Finds SOS, holds 2 seconds                                                                       | < 1 min |
| 8   | Press 🔊 on any screen. "Is the voice clear?"                                             | Krio users hear English (D-037) — note how they feel about it                                    | —       |

Patrol ticking and pay are not built yet (Phases 5 and 8), so they are not tested now.

**After the session:** add one row per guard per task to the table above (anonymise: "Guard A, reads a little"). In admin, check each guard's **Clock-ins**: photo present, clock-out shows "Sent later (no signal)", and note any **Check** reasons.

## Phase 10 final usability round — how to run it (founder)

SPEC §5.4 and §18 Phase 10: "a final usability round with guards and admins". **Claude cannot do this part**: it needs real people. Phase 10 is only "done" when both sessions below pass. Plan half a day.

**You need:** a test copy of the system (not the live one: a laptop running `pnpm dev`, or a second server), a fresh demo company (`pnpm db:seed --guards 20 --sites 5`), one low-end Android phone with the latest **pilot** build (RUNBOOK §2.2; the build must include My Pay, patrols and the photo consent card), a laptop for the office tester, a stopwatch, and this page printed.

**Rules:** say only the task in the table, in the tester's language. Don't point or help unless they are stuck for over 1 minute, and write down exactly where. Tell guards it is the app being tested, not them.

### A. Guards (at least 5, different reading levels — include at least 2 who read little)

Before each guard: office → the guard → **Send the app → Make a code**; give them a shift at the test site starting now; set the patrol interval to 15 minutes.

| #   | Task (say only this)                                    | Pass if, without help…                                  | Target  |
| --- | ------------------------------------------------------- | ------------------------------------------------------- | ------- |
| 1   | "Set up the app with this code."                        | language picked, both consents read (or heard), PIN set | < 3 min |
| 2   | "Start work."                                           | clocked in with the face steps                          | < 2 min |
| 3   | "Show that you walked your round." (wait for the card)  | patrol ticked (or a problem reported with a chip)       | < 2 min |
| 4   | "How much money have you made this month?"              | opens **My Pay** and says the amount (or presses 🔊)    | < 2 min |
| 5   | "Why is this money taken off?" (point at a deduction)   | reads or hears the reason line                          | < 2 min |
| 6   | "You are in danger. What do you do?" (say it's a test)  | finds SOS and holds it                                  | < 1 min |
| 7   | Airplane mode on. "Finish work." Then airplane mode off | clocked out; later sees "All sent ✓"                    | < 2 min |

**Pass (SPEC):** every guard does tasks 2, 3, 4 and 6 within 2 minutes each, without help.

### B. Office staff (at least 2 people with basic computer skills, who have never seen GuardOps)

Give them the owner sign-in of a **new empty company** (console → New company), already past the welcome steps.

| #   | Task (say only this)                                                  | Pass if, without help…                            |
| --- | --------------------------------------------------------------------- | ------------------------------------------------- |
| 1   | "Add the site 'Lumley Bank' at this address and draw its fence."      | site saved with a boundary                        |
| 2   | "Add the guard Fatmata Kamara, badge 120, salary 1,500 a month."      | guard saved with the salary                       |
| 3   | "Make Fatmata work days, 7 to 7, at Lumley Bank every day next week." | a week of shifts appears in Schedule              |
| 4   | "Who is late today?" (on the seeded demo company)                     | opens **Today** or **Alerts** and names the guard |
| 5   | "How much will guard Mohamed get paid this month, and why?"           | opens **Pay**, opens the guard, reads the lines   |
| 6   | "A guard left and asks for a copy of their data." (demo company)      | guard → **Personal data → Download data**         |

**Pass (SPEC):** tasks 1–3 together in **under 10 minutes**, without help. Tasks 4–6 are extra. Write down anything they hesitate over.

### After the round

Add one row per person per task to the **Sessions** table above (anonymised: "Guard C, reads a little"; "Office B, uses a computer daily"). Send Claude the rows marked "What confused them" — each one gets a fix and a re-test before Phase 10 is approved.
