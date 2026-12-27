# Switching from Guesty Lite to Beds24

One listing, four booking sources (Airbnb, VRBO, Booking.com, direct). Everything moves on the same day.
Do phases 1 and 2 at your own pace, then pick a **quiet day with no check-ins or check-outs** for phase 3.

Menu names come from the Beds24 wiki and may differ slightly from what you see. Beds24's in-app **HELP**
links on each settings page are the source of truth.

## Phase 1 · Save what's in Guesty (15 min)

- [ ] **Export your reservation history.** Guesty Lite → side menu **Reservation report** → **Columns**
      (top right): turn on every column → export CSV. It arrives by email. Keep the file; the dashboard will
      import it so your revenue and occupancy history doesn't start at zero.
- [ ] **Copy your auto-message texts** (every template and when it's sent) into a document.
- [ ] **Write down your direct booking site's address** and whether it uses your own domain.
- [ ] **Screenshot your Airbnb, VRBO and Booking.com calendars** for the next 12 months, including blocked
      dates. Beds24 doesn't import blocked dates, so you'll re-enter them.

## Phase 2 · Set up Beds24 before connecting anything (1–2 hours)

Nothing here touches your live listings yet.

- [ ] **Property and room**: name, address, photos, description, amenities, house rules, check-in/out times.
      VRBO's connection checks this content and lists anything missing as "Fix Content Errors".
- [ ] **Import your Guesty history**: app → Settings → Guesty history import → upload the CSV from Phase 1 →
      preview → import. Do this after Beds24 is connected (DEPLOY.md §6) so the history lands on your Beds24
      room; imported earlier, it sits in its own property until Beds24 has exactly one room, then moves over
      automatically. The price suggestion in the next step, and the analytics, need it (20 nights at least).
- [ ] **Prices and minimum stays for the next 12 months.** This is the most important step: if prices
      aren't set when you connect, Beds24 sends its base rate and **overwrites your current Airbnb/VRBO
      prices**. Match what's live on Airbnb today. Quickest: on the dashboard's **Pricing** page, click
      "Suggest from my history", review the rules, then **Apply → Next 12 months**. (Or set ranges by hand on
      the **Rates** page.) Then check a few nights in Beds24.
- [ ] **Rate guard: dates that open later.** Booking calendars roll forward a day at a time, and a night
      nobody has priced sells at whatever default is lying around (this is how a graduation weekend goes at an
      ordinary rate). Once a base price is set, the dashboard's **rate guard** (Pricing page) looks 18 months
      ahead every day and prices each night as it comes into view, never below the same night a year earlier
      (what a guest paid for it, or the price your calendar holds for it, whichever is higher). Nights
      already on sale are yours: it lists the ones below their year-earlier rate, or below an event's rate,
      and changes nothing until you press **Raise**. Do that review now, and again after the Guesty history
      is imported.
- [ ] **Check the event dates** (Pricing → Events). UW Commencement, move-in and Frontier Days are worked out
      by rule and marked "estimated": confirm each against the real calendar and set the percentages to what
      those weekends are worth to you. They repeat every year with your numbers. Football weekends don't
      repeat by rule: run the **event scout** when the schedule comes out.
- [ ] **Beds24's own fallbacks**, in case a night ever does reach a channel without a price:
      - Settings → Channel Manager → Airbnb → Specific Content → **Dates with no price**: keep the default
        **Close the Room** (not "Base Price").
      - Settings → Channel Manager → Property Content → Room Content → **Rack Rate**: set it deliberately
        high (your best weekend rate). Beds24 falls back to it for up to a year when nothing else is set.
      - Leave **Max Days in Advance** at 365 or less on every channel. The guard prices 18 months ahead, so
        each night has its price about six months before guests can book it. If you ever sell further out
        (Channel Manager → "Export data" = 2 years), raise the guard's "days ahead" on the Pricing page to
        match.
- [ ] **AirDNA**: its pricing connects through Guesty (or straight to Airbnb), not Beds24, so it stops setting
      your prices when Guesty goes. Don't reconnect it straight to Airbnb: it would fight Beds24 over Airbnb
      prices and leave VRBO and Booking.com out. The dashboard's **Pricing** page takes over (run the **event
      scout** once so upcoming events are in), and you can keep AirDNA's market data as a reference.
- [ ] **Blocked dates** from your screenshots (Rates page → select the nights → "block").
- [ ] **Automated messages (dashboard → Automations)**: edit the starter messages to match your Guesty ones
      (wording and timing), and add any others. Put your Wi-Fi, address, parking etc. under **Property
      details** so they can be used as `{wifi_password}`-style fill-ins. Write plain text: Airbnb and
      Booking.com don't show formatting, and Booking.com doesn't allow links. **Leave them all off** for now;
      Guesty is still messaging guests. Don't set the same messages up as Beds24 Auto Actions.
- [ ] **Booking confirmation template** (Beds24: Settings → Guest Management → Confirmation Messages). VRBO
      requires a confirmation from the channel manager, so keep Beds24's one even with the dashboard's
      "Booking confirmation" automation (or switch that automation to exclude VRBO).
- [ ] **Door codes (dashboard → Locks)**: add your Seam API key, click **Connect Yale account**, set both
      locks to open your property, and check the check-in/checkout times. Leave **automatic guest codes
      off** for now; Guesty is still making codes.
- [ ] **Door code in the check-in message**: the "Check-in instructions" automation already includes
      `{door_code}`, and waits rather than sends if a code isn't ready. Keep it within 14 days of arrival (the
      Locks page "create codes" setting). The code is also saved on the Beds24 booking (`[GUESTCUSTOMQ10]`)
      if you ever want it in a Beds24 message.
- [ ] **Booking page for direct bookings**: set up Beds24's booking page and connect a payment provider
      (e.g. Stripe) for deposits and payments. Make a test booking, then cancel it.

## Phase 3 · Switch-over day (2–3 hours)

Do one channel at a time, and check each before moving on.

**Airbnb**
- [ ] In Guesty, disconnect the Airbnb listing.
- [ ] In Beds24: Settings → Channel Manager → Airbnb → connect your account → map the room to your
      **existing** listing (don't create a new one; that would lose your reviews) → check prices →
      **import upcoming bookings**.
- [ ] When connecting, make sure the permission list includes **messaging**, so Auto Actions reach guests.
- [ ] Compare Beds24's calendar against Airbnb's **date by date** for the next 12 months. The wiki notes
      the import may miss some long or in-progress stays, so add anything missing by hand.
- [ ] Open your Airbnb listing as a guest and search a few dates (don't book) to confirm price and
      availability look right.

**Booking.com**
- [ ] Disconnect in Guesty (Booking.com may also need you to switch the connectivity provider in the
      Extranet).
- [ ] In Beds24: connect, map the room, **import upcoming bookings**, check the calendar, then turn on
      two-way sync.

**VRBO**
- [ ] Disconnect in Guesty.
- [ ] In Beds24: Settings → Channel Manager → VRBO → Mapping → enable the room → fix any content errors →
      Account → generate the VRBO Software ID (needs a credit card) → **Connect with Vrbo** and follow the
      steps.
- [ ] ⚠️ **VRBO only sends bookings made after you connect.** Add every existing upcoming VRBO booking to
      Beds24 by hand (or via iCal) **before** the calendar goes live, or those dates could be sold twice.

**Turno**
- [ ] In Turno, replace the property's Guesty calendar link with the dashboard's **Cleaning → Turno link**.
      Turno creates a cleaning at each checkout. Unlike Beds24's own calendar link, this one lists real stays
      only, so blocked dates don't create stray cleanings.
- [ ] Check Turno's schedule for the next month matches the dashboard's Cleaning page.

**Door codes**
- [ ] Turn off Guesty's lock automation / check-in message, so guests don't get two different codes.
- [ ] On the Locks page, turn on **automatic guest codes**. Every upcoming guest within 14 days gets a code
      on both locks (last 4 digits of their phone), saved to their Beds24 booking.
- [ ] ⚠️ **Guests who already received a Guesty code**: leave those Guesty codes on the locks (they show
      under "Other codes"), so those guests can still get in. Their new code may differ, because the app
      won't reuse a code that's already on a lock. Delete the Guesty codes after those guests check out.
- [ ] Check the Dashboard: every arrival in the next few days shows 🔑 with its code and no ⚠.
- [ ] On the Automations page, preview "Check-in instructions" with an upcoming booking and confirm the code
      appears.

**Direct bookings**
- [ ] Point your direct booking link (or domain) at the Beds24 booking page.
- [ ] Add any existing direct bookings to Beds24 by hand, with the guest's **email and mobile number**.
- [ ] ⚠️ **Messages to direct guests are yours to send.** Beds24 only delivers app messages on Airbnb,
      Booking.com and VRBO. For a direct booking, each automated message that comes due appears on the
      Dashboard ("to send by hand") and as a phone alert; open it in the **Inbox** to copy it, or tap
      **Email** / **Text** to open it ready to send, then press **I've sent it**. Nothing is sent for you,
      and the Inbox reply box is replaced by the same email and text buttons.

**Automated messages**
- [ ] Turn off Guesty's automated messages.
- [ ] After **every** channel is connected and Beds24 has synced, switch on your automations (dashboard →
      Automations). Nothing already due is sent, and a booking that arrives in the dashboard more than a
      day after it was made (everything imported from the channels today) gets no "after booking" message.
      Check **Coming up** lists what you expect, and skip anything a guest already received from Guesty.
- [ ] Don't switch them on earlier: a channel connected afterwards would bring its bookings in as new.

**Messages**
- [ ] Open the dashboard's **Inbox** and check a recent Airbnb conversation shows up. If Airbnb messages
      are missing, reconnect Airbnb in Beds24 and make sure the permission list includes messaging.
- [ ] Send yourself a test reply on a booking (or reply to a real guest question) and confirm it appears in
      the guest's Airbnb/VRBO/Booking.com thread.
- [ ] Edit the saved replies (Inbox → a conversation → "Edit saved replies") to match your voice.

**Wrap-up**
- [ ] In the dashboard, press **Sync** and check every upcoming booking appears with the right channel,
      guest and total.
- [ ] Watch the first few days closely: a new booking on each channel should appear in Beds24, the
      dashboard and Turno.
- [ ] Only then cancel Guesty. Keep the history export.
- [ ] In Railway, enter the four settings in DEPLOY.md §4a (health check, restart policy, shutdown time, builder).
      They used to come from a file in this repository that Railway stops reading on 1 January 2027.

**Things only the live account can show** (the app is tested against a stand-in for Beds24; check these once
with the real one, on switch-over day or the day after)
- [ ] **Pricing → Rate guard** says "priced through" a date about 18 months out, with no warning that Beds24
      wouldn't return prices beyond a year. If it warns, the guard still prices each night the day it
      opens, so keep the Rack Rate fallback above set high.
- [ ] After the Guesty history is imported, open a past commencement or football weekend on the Pricing page
      and check **Same night a year earlier** shows what that night really sold for (the nightly rate,
      without the cleaning fee).
- [ ] A new Airbnb booking's **Total** in the dashboard matches the payout breakdown in Airbnb. If it
      includes the cleaning fee or tax where you expected the room rate alone, the Money and Pricing pages
      will read slightly high for that channel.
- [ ] Cancel a test booking in Beds24 and press **Sync**: it shows as cancelled, and its nights reopen.
- [ ] Send one reply from the Inbox on each channel and read it in that channel's own app: the text arrives
      once, unchanged.
- [ ] Sign in with a wrong password twice from your phone, then correctly: you get in (the sign-in guard
      counts your phone, not Railway's proxy).
- [ ] If you use your own domain for the booking site, open a guidebook link from an automated message and
      check it uses the address you expect.

## Direct booking site (replaces Guesty's)

1. In Beds24: **Settings → Payments → Payment Gateways → Stripe**: connect Stripe and set capture so guests pay
   when they book. For a damage deposit, add a payment rule that authorises without capturing (a hold).
2. In Beds24: **Settings → Booking Engine**: check the booking page shows your room and prices, link the rental
   agreement (the app's **Booking site** page shows its address) in the terms, and make sure the booking
   confirmation email to guests is switched on (direct guests don't get Airbnb's emails).
3. In the app: **Booking site** → **Load the built-in listing** (the Cozy Craftsman's description, room-by-room
   layout, amenities and photos, carried over from the Guesty page). Then fill in what was deliberately left
   out of the public code: **contact email and phone**, **maximum guests**, **cleaning fee**, your
   **cancellation policy**, and any pet fee (under House rules). Read the amenities list once against the house
   (laundry and garage in particular). Paste your Beds24 booking page link if it differs, preview, then tick
   **Site is live**.
4. Optional: add your own domain (e.g. book.yourdomain.com) as a custom domain on the Railway service, point its
   CNAME at Railway, and enter it on the Booking site page.
5. Make a test booking for a night far ahead, then cancel it in Beds24. Then point Guesty's direct booking links
   at the new site before cancelling Guesty.

## Guidebook (replaces TouchStay)

1. In the app: **Guidebook** → fill in check-in steps, Wi-Fi, the house guide, local tips and the checkout list.
   Use **Preview** to see it as your next guest will.
2. Add `{guidebook_link}` to the "Check-in instructions" automation (and any saved replies). The door code also
   shows in the guidebook from the chosen number of days before check-in.
3. For direct bookings, tick **Direct guests check in online first** to collect the agreement signature and an ID.
