# Proof of Looking

A dated, sealed log of searches in official medical-device safety sources, including the searches that found nothing.

It runs every day in the cloud for 12 kinds of device and publishes the results as free sample logs.

## Sources
- FDA incident reports (MAUDE) and FDA recalls, through openFDA
- UK safety notices from the MHRA
- Health Canada recalls
- Medical literature in PubMed

Germany, Switzerland and the EU database are not covered yet.

## Rules it follows
- A search that fails is logged as "not checked", never as zero. The next good check covers the gap.
- A zero from the FDA, MHRA or Health Canada counts only if the source returned other records for the same period.
- Every entry includes the seal of the entry before it, so a change, deletion or back-dating shows.
- Changing the search words starts that search again from the first day.

## Check the log yourself
You need Node 22.

    node recorder.mjs verify

GitHub also signs the log after each daily run. With the GitHub command line, this confirms that a copy was produced by this project on that day:

    gh attestation verify log/log.jsonl --repo kaisitsme/proof-of-looking

## Limits
This is a record of searches. It is not medical or regulatory advice, it does not judge whether a device is safe, and it does not by itself meet any regulation. Word searches can miss records that use other words. Not affiliated with any regulator.

## Reuse
The data belongs to its sources and keeps their licences: openFDA (CC0), Open Government Licence v3.0 (UK) and Open Government Licence – Canada. The code and page design are published for inspection only. All rights reserved.
