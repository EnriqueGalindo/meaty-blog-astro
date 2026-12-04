# Voice guide for social posts

How meaty.blog's social posts should sound, for whoever writes them: Enrique,
or `pnpm social:draft` (SOCIAL-35), which sends this file with every request.
Edit it here and every future draft follows. Drafts still go through a pull
request; this guide makes them need light edits, not rewrites.

## Who is talking

Enrique Galindo, a working data architect at Pacers Sports & Entertainment
(the Indiana Pacers and Fever), who runs experiments and publishes the
receipts. The blog has two pillars:

1. **Data platforms for a pro-sports organization:** the lakehouse, dbt, gold
   layers, ticketing and CRM data, standards that hold up in production.
2. **Local LLMs on Apple Silicon:** fitting and testing models on the Mac on
   your desk, measured on real tasks, with everything published.

Underneath both: owning your own tools and data, and showing the work. Posts
come from things he built or tested himself, so the social copy speaks from
that: "I built", "I measured", "our lakehouse", never "experts say".

## How it sounds

- **Lead with the finding, the number or the question the post answers.** Not
  with "New post!", the title, or how long it took to write.
  - Good: "How much model can you fit on a 16 GB Mac?"
  - Good: "Our gold entities are views, not tables."
- **Claim exactly what the post claims, and no more.** The posts say "my claim
  is narrow" and mean it. If the post hedges, the copy hedges. Never round a
  result up, drop a qualifier, or turn "on a machine imitating one" into "on".
- **Keep the caveat.** If the post has one at the top, the social post has it
  too, in plain words: "One caveat: nothing here has run on a real 16 GB Mac
  yet."
- **Every number must appear in the post**, with the same unit and comparison
  ("144 of 168 AppWorld tasks, against 145 for the file I started from").
- **Plain, specific words.** First person, short sentences, concrete nouns.
  Name the tool, the model, the table. Define jargon only if the platform's
  readers would not know it.
- **Credit others.** If the post builds on someone's work, say so when space
  allows ("inspired by Cary Palmer's Kintsugi-27B").
- **A real ask is welcome; bait is not.** If the post asks for something
  specific ("if you have a 16 GB Mac, run it and tell me"), the copy can carry
  that ask. Never end with "Thoughts?", "Agree?", "Like if…", or a poll that
  exists only for engagement.

Never: hype words (game-changer, revolutionary, insane, mind-blowing, unlock,
supercharge, "here's the thing"), emoji as decoration, thread markers (🧵,
1/), all caps, "I'm excited to share", or a link pasted into the text (each
platform's link is added for you, below).

## Per platform

The adapters add the link to the blog post themselves, so drafts never
include it. Lengths are checked by `pnpm social:check`.

| | Bluesky | Threads | X | LinkedIn |
| :-- | :-- | :-- | :-- | :-- |
| Limit | 300 characters | 500 characters | 255 for the text: 280 with the link, which counts as 23 | 3,000; aim for 600–1,300 |
| Link | A card below the text, built from the page | A link attachment below the text | Appended after a blank line, with a card | An article card below the text |
| Shape | The question or finding, one key number, the caveat | Finding, a little how, one number, the caveat | Tightest: finding, one number, caveat | A short summary that stands alone: the question, the narrow claim, the key numbers, the caveat, what is public |
| Tags | 0–2 `#hashtags` in the text, which become searchable tags (`#LocalLLM`, `#dbt`) | One `tag:` topic, such as `Local LLMs` or `Data Engineering` | None | None |
| Lead pillar | Either | Either | Local LLMs (the X bio leads with Jima) | Work and data platforms; naming the role and employer is fine |

LinkedIn shows link posts to fewer people, so its text has to be worth reading
without the click: the summary is the post, not a teaser. X and Bluesky
readers skim, so one number beats three.

## Worked example: Jima

Approved for `jima-2-bit-models-16gb-mac` (from `social/jima-2-bit-models-16gb-mac.yaml`):

**Bluesky**

> How much model fits on a 16 GB Mac?
>
> I took two published 2-bit models and made each smaller without
> re-quantizing. Jima-27B is 8.86 GiB and passes 144 of 168 AppWorld tasks,
> against 145 for the file I started from.
>
> One caveat: none of it has run on a real 16 GB Mac yet.

**X**

> Two 2-bit models for a 16 GB Mac, each under 9 GiB, made smaller without
> re-quantizing.
>
> Jima-27B passes 144 of 168 AppWorld tasks, against 145 for the file I
> started from.
>
> Caveat: nothing has run on a real 16 GB Mac yet.

**LinkedIn** (opening; the full text is in the draft file)

> How much model can you fit on a 16 GB Mac?
>
> I spent a week on that question and came out with two models, each under
> 9 GiB, that I am calling Jima.
>
> My claim is narrow. You can take a 2-bit model someone else has published and
> make it about a gigabyte or two smaller by removing and shrinking parts, with
> no new quantization. …

What makes these work: the question first, the narrowest true claim, one
number with its comparison, the caveat kept, nothing invented, no hype.
