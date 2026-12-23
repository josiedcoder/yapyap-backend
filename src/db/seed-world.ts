import { eq, inArray } from "drizzle-orm";
import { config } from "../config.js";
import { db } from "./client.js";
import {
  conversations,
  events,
  follows,
  giftSends,
  houseMembers,
  housePosts,
  liveMessages,
  liveStage,
  lives,
  messages,
  notifications,
  profileVisits,
  stories,
  houses,
  users,
} from "./schema.js";

// The worldwide cast: YapLive is for people everywhere, so the sample data mixes the
// original African cast with people from Asia, Europe, the Americas and the Middle East.
// Adds only what isn't there yet (checked by the handle "priya"), so it runs on a fresh
// seed and on a database that already has the first sample people.

const S = (folder: string, file: string) => `${config.S3_PREFIX}seed/${folder}/${file}`;
const photo = (k: string) => S("photos", `${k}.jpg`);
const clip = (k: string) => ({ video: S("videos", `${k}.mp4`), poster: S("posters", `${k}.jpg`) });
const scene = { stage: S("scenes", "stage-mic.jpg"), cafe: S("scenes", "cafe-interior.jpg"), blueRoom: S("scenes", "blue-light-room.jpg"), mirror: S("scenes", "vanity-mirror.jpg") };
const minutesAgo = (m: number) => new Date(Date.now() - m * 60000);
const daysAhead = (d: number, hour: number) => {
  const t = new Date(Date.now() + d * 86400000);
  t.setUTCHours(hour - 1, 0, 0, 0);
  return t;
};
const parseCount = (s: string) => Math.round(parseFloat(s) * (s.endsWith("M") ? 1e6 : s.endsWith("K") ? 1e3 : 1));

type WorldSeed = {
  name: string;
  gender: "woman" | "man";
  city: string;
  town: string;
  country: string;
  nationality: string;
  languages: string;
  job: string;
  followers: string;
  verified?: boolean;
  bio?: string;
  /** A clip's poster as the main photo, for people who only appear in a clip. */
  poster?: string;
};

export const worldPeople: Record<string, WorldSeed> = {
  priya: { name: "Priya", gender: "woman", city: "Mumbai", town: "Bandra", country: "IN", nationality: "Indian", languages: "English, Hindi, Marathi", job: "Singer", followers: "74K", verified: true, bio: "Singer. Bollywood, indie and your requests, every night at 9." },
  ananya: { name: "Ananya", gender: "woman", city: "Bengaluru", town: "Indiranagar", country: "IN", nationality: "Indian", languages: "English, Hindi, Kannada", job: "Dancer", followers: "12K" },
  kavya: { name: "Kavya", gender: "woman", city: "Delhi", town: "Hauz Khas", country: "IN", nationality: "Indian", languages: "English, Hindi", job: "Home cook", followers: "9.1K", bio: "Home cook. Ask me for any recipe, I'll cook it live." },
  mei: { name: "Mei", gender: "woman", city: "Singapore", town: "Tiong Bahru", country: "SG", nationality: "Singaporean", languages: "English, Mandarin", job: "Lifestyle creator", followers: "56K", verified: true, bio: "Food, travel and late night chats. Say hi!" },
  yuna: { name: "Yuna", gender: "woman", city: "Seoul", town: "Hongdae", country: "KR", nationality: "Korean", languages: "Korean, English", job: "Student", followers: "8.4K" },
  lin: { name: "Lin", gender: "woman", city: "Taipei", town: "Da'an", country: "TW", nationality: "Taiwanese", languages: "Mandarin, English", job: "Makeup artist", followers: "31K", verified: true, bio: "Makeup artist. Soft glam tutorials on Wednesdays." },
  sofia: { name: "Sofía", gender: "woman", city: "Mexico City", town: "Roma Norte", country: "MX", nationality: "Mexican", languages: "Spanish, English", job: "Photographer", followers: "6.2K" },
  isabela: { name: "Isabela", gender: "woman", city: "São Paulo", town: "Pinheiros", country: "BR", nationality: "Brazilian", languages: "Portuguese, English", job: "Fitness coach", followers: "41K", verified: true, bio: "Fitness coach. Morning workouts live, come sweat with me." },
  valentina: { name: "Valentina", gender: "woman", city: "Bogotá", town: "Chapinero", country: "CO", nationality: "Colombian", languages: "Spanish, English", job: "Podcaster", followers: "15K", bio: "Podcaster. Girls' talk every Thursday." },
  leila: { name: "Leila", gender: "woman", city: "Dubai", town: "Jumeirah", country: "AE", nationality: "Lebanese", languages: "Arabic, English, French", job: "Model", followers: "92K", verified: true, bio: "Model. Get ready with me on Fridays. Be kind in my comments." },
  nour: { name: "Nour", gender: "woman", city: "Cairo", town: "Zamalek", country: "EG", nationality: "Egyptian", languages: "Arabic, English", job: "Poet", followers: "4.8K" },
  emma: { name: "Emma", gender: "woman", city: "London", town: "Shoreditch", country: "GB", nationality: "British", languages: "English", job: "Singer-songwriter", followers: "38K", verified: true, bio: "Singer-songwriter. Open mic on Fridays, everyone gets a turn." },
  chloe: { name: "Chloe", gender: "woman", city: "Los Angeles", town: "Silver Lake", country: "US", nationality: "American", languages: "English", job: "Gamer", followers: "27K", bio: "Gamer. Ludo queen, chess in progress. Come and try me." },
  sophie: { name: "Sophie", gender: "woman", city: "Berlin", town: "Kreuzberg", country: "DE", nationality: "German", languages: "German, English", job: "Artist", followers: "5.5K" },
  hana: { name: "Hana", gender: "woman", city: "Tokyo", town: "Shibuya", country: "JP", nationality: "Japanese", languages: "Japanese, English", job: "Travel vlogger", followers: "19K", verified: true, poster: "hana-live", bio: "Showing you Tokyo one coffee at a time." },
  lucia: { name: "Lucía", gender: "woman", city: "Madrid", town: "Malasaña", country: "ES", nationality: "Spanish", languages: "Spanish, English", job: "Lifestyle creator", followers: "44K", verified: true, poster: "lucia-live", bio: "Morning coffee, good gist, better music. Live most mornings." },
  jia: { name: "Jia", gender: "woman", city: "Kuala Lumpur", town: "Bukit Bintang", country: "MY", nationality: "Malaysian", languages: "Malay, English, Mandarin", job: "Dancer", followers: "13K", poster: "jia-dance" },
  zoe: { name: "Zoe", gender: "woman", city: "Sydney", town: "Bondi", country: "AU", nationality: "Australian", languages: "English", job: "Dancer", followers: "22K", poster: "zoe-dance", bio: "Dance challenges every weekend. Send me your song." },
  nina: { name: "Nina", gender: "woman", city: "Toronto", town: "Queen West", country: "CA", nationality: "Canadian", languages: "English, French", job: "DJ", followers: "7.7K", poster: "nina-night" },
  arjun: { name: "Arjun", gender: "man", city: "Mumbai", town: "Andheri", country: "IN", nationality: "Indian", languages: "English, Hindi", job: "Actor", followers: "33K", verified: true, bio: "Actor. Late night chats and behind the scenes." },
  rohan: { name: "Rohan", gender: "man", city: "Hyderabad", town: "Banjara Hills", country: "IN", nationality: "Indian", languages: "English, Hindi, Telugu", job: "Gamer", followers: "9.9K" },
  minh: { name: "Minh", gender: "man", city: "Ho Chi Minh City", town: "District 1", country: "VN", nationality: "Vietnamese", languages: "Vietnamese, English", job: "Barista", followers: "3.9K" },
  diego: { name: "Diego", gender: "man", city: "Los Angeles", town: "Echo Park", country: "US", nationality: "American", languages: "English, Spanish", job: "Comedian", followers: "64K", verified: true, bio: "Comedian. Stand-up warm-ups live, you pick the topic." },
  carlos: { name: "Carlos", gender: "man", city: "Miami", town: "Little Havana", country: "US", nationality: "Cuban American", languages: "English, Spanish", job: "Chef", followers: "18K" },
  liam: { name: "Liam", gender: "man", city: "Dublin", town: "Temple Bar", country: "IE", nationality: "Irish", languages: "English", job: "Footballer", followers: "7.1K" },
  luca: { name: "Luca", gender: "man", city: "Milan", town: "Navigli", country: "IT", nationality: "Italian", languages: "Italian, English", job: "Barber", followers: "5.3K" },
  omar: { name: "Omar", gender: "man", city: "Istanbul", town: "Kadıköy", country: "TR", nationality: "Turkish", languages: "Turkish, English", job: "Musician", followers: "11K" },
  noah: { name: "Noah", gender: "man", city: "Toronto", town: "Leslieville", country: "CA", nationality: "Canadian", languages: "English", job: "Photographer", followers: "4.4K" },
  mateo: { name: "Mateo", gender: "man", city: "Buenos Aires", town: "Palermo", country: "AR", nationality: "Argentine", languages: "Spanish, English", job: "Podcaster", followers: "26K", verified: true, poster: "mateo-live", bio: "Podcaster. Hot takes, football and whatever you ask me." },
};

/** Live chat lines from all over, for the sample lives. */
export const WORLD_CHAT = [
  "watching from Mumbai 🇮🇳", "hola desde Bogotá!", "greetings from Seoul", "London in the building", "this is too good",
  "do the slow one next", "first time here, love it", "who else is here from Manila?", "hahaha stop", "the vibes tonight",
  "Lagos is watching 🔥", "olá from São Paulo", "can I join the stage?", "play it again!",
];

export async function seedWorld() {
  const [done] = await db.select({ id: users.id }).from(users).where(eq(users.handle, "priya"));
  if (done) return false;

  /* people */
  const id: Record<string, string> = {};
  for (const [key, p] of Object.entries(worldPeople)) {
    const followers = parseCount(p.followers);
    const main = p.poster ? S("posters", `${p.poster}.jpg`) : photo(key);
    const [row] = await db
      .insert(users)
      .values({
        handle: key,
        name: p.name,
        avatar: S("avatars", `${key}.jpg`),
        photo: main,
        photos: [main, S("avatars", `${key}.jpg`)],
        bio: p.bio ?? `${p.job} from ${p.city}. Say hi in my lives.`,
        city: p.city,
        country: p.country,
        town: p.town,
        discoverable: true,
        gender: p.gender,
        nationality: p.nationality,
        job: p.job,
        languages: p.languages,
        verified: !!p.verified,
        demo: true,
        baseFollowers: followers,
        coins: 1_000_000,
        starsTotal: Math.round(followers * (0.3 + Math.random() * 0.6)),
        coinsSpent: Math.round(2000 + Math.random() * 60000),
        profileDone: true,
        createdAt: new Date(p.verified ? "2025-04-02" : "2026-08-20"),
      })
      .returning({ id: users.id });
    id[key] = row!.id;
  }

  // The first cast, so lives and houses can mix both.
  const firstCast = await db.select({ id: users.id, handle: users.handle }).from(users).where(eq(users.demo, true));
  for (const r of firstCast) id[r.handle] ??= r.id;
  const [tester] = await db.select({ id: users.id }).from(users).where(eq(users.email, "tester@yapyap.test"));
  const me = tester?.id;
  const P = (k: string) => {
    const v = id[k];
    if (!v) throw new Error(`No sample person ${k}`);
    return v;
  };
  const has = (k: string) => !!id[k];
  const world = Object.keys(worldPeople);
  const everyone = Object.keys(id);

  /* follows: the new people follow each other and some of the first cast, and back */
  const followRows: { followerId: string; followeeId: string }[] = [];
  for (const a of world) for (const b of everyone) if (a !== b && Math.random() < 0.14) followRows.push({ followerId: P(a), followeeId: P(b) });
  for (const a of everyone) for (const b of world) if (a !== b && Math.random() < 0.08) followRows.push({ followerId: P(a), followeeId: P(b) });
  if (me) {
    for (const k of ["priya", "lucia", "mei", "diego", "emma", "hana", "leila"]) followRows.push({ followerId: me, followeeId: P(k) });
    for (const k of ["arjun", "isabela", "minh", "sofia", "liam"]) followRows.push({ followerId: P(k), followeeId: me });
  }
  if (followRows.length) await db.insert(follows).values(followRows).onConflictDoNothing();

  /* houses */
  const houseSeeds = [
    { slug: "world-kitchen", name: "World Kitchen", cover: scene.cafe, about: "Recipes from every corner of the world. Cook along live, share what you made.", access: "free", host: "kavya", faces: ["carlos", "titi", "mei", "luca"], base: 12800, tags: ["Food"] },
    { slug: "gamers-united", name: "Gamers United", cover: photo("crew"), about: "Ludo, Whot, chess and trash talk in every language. Tournaments on Sundays.", access: "free", host: "chloe", faces: ["rohan", "chidi", "minh", "liam"], base: 18300, tags: ["Games"] },
    { slug: "dance-floor", name: "Dance Floor", cover: S("posters", "zoe-dance.jpg"), about: "K-pop, Amapiano, Bollywood, salsa. Post your moves, learn new ones.", access: "free", host: "zoe", faces: ["jia", "lerato", "ananya"], base: 9700, tags: ["Dance"] },
  ] as const;
  for (const h of houseSeeds) {
    const [row] = await db
      .insert(houses)
      .values({ slug: h.slug, hostId: P(h.host), name: h.name, about: h.about, cover: h.cover, access: h.access, tags: [...h.tags], baseMembers: h.base })
      .onConflictDoNothing()
      .returning({ id: houses.id });
    if (!row) continue;
    const members = new Set<string>([h.host, ...h.faces.filter(has), ...everyone.filter(() => Math.random() < 0.15)]);
    await db.insert(houseMembers).values([...members].map((k, i) => ({ houseId: row.id, userId: P(k), createdAt: minutesAgo(9000 - i) })));
    if (me) await db.insert(houseMembers).values({ houseId: row.id, userId: me, lastReadAt: minutesAgo(1) }).onConflictDoNothing();
    const [a, b] = h.faces.filter(has);
    await db.insert(housePosts).values([
      { houseId: row.id, kind: "system", text: `Welcome to ${h.name}. Be kind, no spam, no selling without asking ${worldPeople[h.host]!.name}.`, createdAt: minutesAgo(300) },
      { houseId: row.id, userId: P(h.host), kind: "text", text: `Hello ${h.name}! Where is everyone watching from today?`, createdAt: minutesAgo(280) },
      { houseId: row.id, userId: P(a ?? h.host), kind: "text", text: "Hello from the other side of the world 👋", createdAt: minutesAgo(260) },
      { houseId: row.id, userId: P(b ?? h.host), kind: "text", text: h.slug === "gamers-united" ? "Ludo rematch tonight, no excuses" : h.slug === "world-kitchen" ? "Made the biryani from Sunday's live 😍" : "New routine drops Saturday!", createdAt: minutesAgo(25) },
    ]);
  }

  /* lives */
  const liveSeeds: { kind: "solo" | "group"; host: string; title: string; viewers: string; cover?: string; clip?: string; guests?: string[]; category: string; stars: string; isNew?: boolean }[] = [
    { kind: "solo", host: "lucia", title: "Morning coffee chat ☕", viewers: "5.2K", clip: "lucia-live", category: "Chat", stars: "14K" },
    { kind: "group", host: "emma", title: "Open mic night", viewers: "3.6K", cover: scene.stage, guests: ["priya", "kofi", "mei", "diego"], category: "Music", stars: "11K" },
    { kind: "solo", host: "hana", title: "Coffee walk in Tokyo", viewers: "3.9K", clip: "hana-live", category: "Travel", stars: "7.6K" },
    { kind: "solo", host: "priya", title: "Singing your requests 🎤", viewers: "4.4K", category: "Music", stars: "16K" },
    { kind: "solo", host: "mateo", title: "Hot takes podcast", viewers: "2.7K", clip: "mateo-live", category: "Talk show", stars: "5.2K" },
    { kind: "group", host: "valentina", title: "Girls' talk", viewers: "2.2K", cover: photo("girls"), guests: ["nour", "lin", "adaeze"], category: "Talk show", stars: "6.1K" },
    { kind: "solo", host: "zoe", title: "Dance challenge", viewers: "1.9K", clip: "zoe-dance", category: "Dance", stars: "3.8K", isNew: true },
    { kind: "solo", host: "leila", title: "Get ready with me", viewers: "4.1K", category: "Fashion", stars: "19K" },
    { kind: "group", host: "chloe", title: "Game night", viewers: "1.7K", cover: photo("crew"), guests: ["rohan", "chidi", "minh", "liam"], category: "Games", stars: "4.4K" },
    { kind: "solo", host: "jia", title: "K-pop dance covers", viewers: "1.4K", clip: "jia-dance", category: "Dance", stars: "2.9K", isNew: true },
    { kind: "solo", host: "diego", title: "Stand-up warm-up", viewers: "3.3K", category: "Comedy", stars: "9.8K" },
    { kind: "group", host: "isabela", title: "Workout together", viewers: "1.1K", cover: photo("golden"), guests: ["sofia", "jabari", "yuna"], category: "Fitness", stars: "2.6K" },
    { kind: "solo", host: "mei", title: "Late night in Singapore", viewers: "2.4K", category: "Chat", stars: "6.9K" },
    { kind: "solo", host: "arjun", title: "Behind the scenes", viewers: "1.6K", category: "Chat", stars: "4.1K" },
  ];
  const gifters = ["leila", "diego", "sade", "arjun", "chidi", "emma"].filter(has);
  const giftChoices = [
    { id: "crown", coins: 199 },
    { id: "mic", coins: 20 },
    { id: "fire", coins: 50 },
    { id: "rose", coins: 1 },
  ];
  for (const l of liveSeeds) {
    const c = l.clip ? clip(l.clip) : null;
    const [row] = await db
      .insert(lives)
      .values({
        hostId: P(l.host),
        kind: l.kind,
        title: l.title,
        category: l.category,
        cover: l.cover ?? null,
        demo: true,
        demoVideo: c?.video ?? null,
        demoPoster: c?.poster ?? null,
        viewers: parseCount(l.viewers),
        peakViewers: parseCount(l.viewers),
        stars: parseCount(l.stars),
        startedAt: minutesAgo(l.isNew ? 5 + Math.random() * 30 : 50 + Math.random() * 90),
      })
      .returning({ id: lives.id });
    const liveId = row!.id;
    const guests = (l.guests ?? []).filter(has);
    if (guests.length) await db.insert(liveStage).values(guests.map((g, i) => ({ liveId, userId: P(g), status: "on" as const, createdAt: minutesAgo(40 - i) })));
    await db.insert(liveMessages).values({ liveId, kind: "system", text: "Welcome to the live. Be kind and keep it fun.", createdAt: minutesAgo(30) });
    for (let i = 0; i < 6; i++) {
      const who = everyone[Math.floor(Math.random() * everyone.length)]!;
      await db.insert(liveMessages).values({ liveId, userId: P(who), kind: "chat", text: WORLD_CHAT[(i * 3 + liveSeeds.indexOf(l)) % WORLD_CHAT.length]!, createdAt: minutesAgo(20 - i * 3) });
    }
    for (const [i, g] of gifters.entries()) {
      if (g === l.host) continue;
      const gift = giftChoices[i % giftChoices.length]!;
      const count = i === 0 ? 3 : i === 1 ? 5 : 2;
      await db.insert(giftSends).values({ fromId: P(g), toId: P(l.host), liveId, giftId: gift.id, count, coins: gift.coins * count * (6 - i), createdAt: minutesAgo(15 - i) });
    }
  }

  /* stories */
  const storySeeds: [string, { clip?: string; image?: string; caption?: string; hoursAgo: number }[]][] = [
    ["lucia", [{ clip: "lucia-live", caption: "Buenos días from Madrid", hoursAgo: 1.5 }]],
    ["hana", [{ clip: "hana-live", caption: "Tokyo mornings", hoursAgo: 2.5 }]],
    ["zoe", [{ clip: "zoe-dance", caption: "New routine, rate it", hoursAgo: 3 }]],
    ["nina", [{ clip: "nina-night", caption: "Late night in Toronto", hoursAgo: 5 }]],
    ["priya", [{ image: photo("priya"), caption: "Tonight at 9 🎤", hoursAgo: 4 }]],
    ["mei", [{ image: photo("mei"), caption: "Found the best laksa", hoursAgo: 6 }]],
    ["leila", [{ image: photo("leila"), caption: "Friday glam", hoursAgo: 7 }]],
    ["isabela", [{ image: photo("golden"), caption: "Sunset run with the girls", hoursAgo: 9 }]],
    ["emma", [{ image: photo("friends"), caption: "Open mic crew 💛", hoursAgo: 10 }]],
  ];
  for (const [who, frames] of storySeeds) {
    for (const f of frames) {
      const created = minutesAgo(f.hoursAgo * 60);
      const c = f.clip ? clip(f.clip) : null;
      await db.insert(stories).values({
        userId: P(who),
        kind: c ? "video" : "image",
        media: c?.video ?? f.image!,
        poster: c?.poster ?? null,
        caption: f.caption ?? null,
        createdAt: created,
        expiresAt: new Date(created.getTime() + 24 * 3600000),
      });
    }
  }

  /* events */
  const eventSeeds = [
    { title: "Open Mic Night", host: "emma", d: 2, h: 20, online: false, place: "Shoreditch, London", price: "£12", going: 180, cover: photo("friends"), about: "Sign up on the night, sing one song, cheer for everyone. Live on YapLive for anyone who can't make it." },
    { title: "Bollywood Karaoke", host: "priya", d: 1, h: 17, online: true, place: "Online · Priya", coins: 150, going: 640, cover: photo("priya"), about: "An hour of Bollywood hits. Request a song with a gift, sing along from wherever you are." },
    { title: "K-pop Dance Class", host: "jia", d: 5, h: 13, online: true, place: "Online · Jia", coins: 100, going: 210, cover: S("posters", "jia-dance.jpg"), about: "Learn a full K-pop chorus in 45 minutes. Beginners welcome." },
    { title: "Rooftop Meetup", host: "isabela", d: 7, h: 18, online: false, place: "Pinheiros, São Paulo", price: "R$ 40", going: 95, cover: photo("crew"), about: "Meet other YapLive creators, take photos, swap tips. Snacks included." },
  ];
  for (const e of eventSeeds) {
    await db.insert(events).values({ hostId: P(e.host), title: e.title, about: e.about, startsAt: daysAhead(e.d, e.h), online: e.online, place: e.place, coins: e.coins ?? null, price: e.price ?? null, cover: e.cover, baseGoing: e.going });
  }

  if (me) {
    /* the tester's inbox: a couple of chats from abroad */
    const threads: [string, [boolean, string, number][], boolean][] = [
      ["lucia", [[true, "Your live this morning was too good 😂", 300], [false, "Thank you for the Crown!! 👑 You made my day", 8], [false, "Same time tomorrow?", 3]], true],
      ["arjun", [[false, "Loved your last live! Collab soon?", 90], [true, "Yes please! Friday?", 70]], false],
    ];
    for (const [who, lines, crown] of threads) {
      const other = P(who);
      const [aId, bId] = me < other ? [me, other] : [other, me];
      const [conv] = await db
        .insert(conversations)
        .values({ aId, bId, startedBy: other, accepted: true, lastAt: minutesAgo(lines[lines.length - 1]![2]), aReadAt: aId === me ? minutesAgo(400) : null, bReadAt: bId === me ? minutesAgo(400) : null })
        .onConflictDoNothing()
        .returning({ id: conversations.id });
      if (!conv) continue;
      if (crown) await db.insert(messages).values({ conversationId: conv.id, senderId: me, giftId: "crown", giftCoins: 199, createdAt: minutesAgo(20) });
      await db.insert(messages).values(lines.map(([mine, text, m]) => ({ conversationId: conv.id, senderId: mine ? me : other, text, createdAt: minutesAgo(m) })));
    }
    await db.insert(notifications).values([
      { userId: me, actorId: P("priya"), kind: "live", text: "is live: Singing your requests 🎤", target: { user: P("priya") }, createdAt: minutesAgo(4) },
      { userId: me, actorId: P("leila"), kind: "gift", text: "sent you 2 Crowns in your live", target: { user: P("leila") }, createdAt: minutesAgo(45) },
      { userId: me, actorId: P("minh"), kind: "follow", text: "started following you", target: { user: P("minh") }, createdAt: minutesAgo(130) },
    ]);
    await db
      .insert(profileVisits)
      .values([["isabela", "discover", 15], ["arjun", "live", 60], ["sofia", "search", 240], ["liam", "nearby", 800]].map(([k, via, ago]) => ({ userId: me, visitorId: P(k as string), via: via as string, at: minutesAgo(ago as number) })))
      .onConflictDoNothing();
  }

  // A few of the first cast's lives get guests from abroad, so their stages mix too.
  const mixes: [string, string[]][] = [["tolu", ["emma", "arjun"]], ["yemi", ["valentina"]], ["amara", ["nina"]]];
  for (const [host, guests] of mixes) {
    if (!has(host)) continue;
    const [live] = await db.select({ id: lives.id }).from(lives).where(eq(lives.hostId, P(host)));
    if (!live) continue;
    const already = await db.select({ userId: liveStage.userId }).from(liveStage).where(eq(liveStage.liveId, live.id));
    if (already.length + guests.length > 8) continue;
    await db.insert(liveStage).values(guests.map((g) => ({ liveId: live.id, userId: P(g), status: "on" as const }))).onConflictDoNothing();
  }

  const n = await db.select({ id: users.id }).from(users).where(inArray(users.handle, world));
  console.log(`Added the worldwide cast: ${n.length} people, ${liveSeeds.length} lives, ${houseSeeds.length} houses, ${eventSeeds.length} events.`);
  return true;
}
