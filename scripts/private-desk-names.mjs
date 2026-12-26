/**
 * Random private desk names.
 *
 * Names are generated once at desk creation and stored on the page. The generator mixes a
 * small curated word pool with a simple slot constructor so the result is silly, readable and
 * still unique after `uniqueName` handles collisions. Pure module: inject `random` for tests.
 */

const EN_NAMES = Object.freeze([
  "The Book of Petty Mischief",
  "Friendship Notes",
  "Madman's Pocket Album",
  "Ledger of Questionable Decisions",
  "Emergency Snack Atlas",
  "Damp Notebook of Regrets",
  "Suspicious Doodle Dossier",
  "The Forbidden Grocery List",
  "Official Grudge Ledger",
  "Pocket Book of Bad Ideas",
  "Mildly Cursed Scrapbook",
  "The Unreasonable Almanac",
  "Secret Lunch Chronicles",
  "The Tiny Mayhem Folder",
  "Overdue Nonsense Collection",
  "Slightly Damp Secret File",
  "The Friendship Miscellany",
  "Pamphlet of Lost Socks",
  "Questionable Errands Tome",
  "The Emergency Grudge Album"
]);

const RU_NAMES = Object.freeze([
  "Книга мелких пакостей",
  "Заметки о дружбе",
  "Карманный альбом безумца",
  "Хроники сомнительных решений",
  "Аварийный атлас перекусов",
  "Сырая тетрадь сожалений",
  "Подозрительная папка каракулей",
  "Запрещённый список покупок",
  "Официальная книга обид",
  "Карманная книга плохих идей",
  "Слегка проклятый скрапбук",
  "Неразумный альманах",
  "Тайные хроники обеда",
  "Крошечная папка хаоса",
  "Просроченный сборник ерунды",
  "Слегка влажное секретное дело",
  "Дружеская всякая всячина",
  "Брошюра о потерянных носках",
  "Сомнительный том поручений",
  "Аварийный альбом обид"
]);

const EN = Object.freeze({
  determiner: ["The", "My", "A", "That", "Our", "This"],
  owner: ["Madman's", "A Cat's", "A Gremlin's", "The Intern's",
    "A Very Tired Wizard's", "A Ghost's", "A Goblin's", "A Librarian's"],
  adjective: ["Petty", "Suspicious", "Unreasonable", "Damp", "Forbidden",
    "Questionable", "Emergency", "Pocket", "Secret", "Tiny", "Official",
    "Overdue", "Absurd", "Grubby", "Slightly Cursed"],
  book: ["Book", "Ledger", "Atlas", "Notebook", "Almanac", "Album", "Dossier",
    "Scrapbook", "Miscellany", "Pamphlet", "Chronicle", "Tome", "Folder"],
  topic: ["Mischief", "Friendship", "Regrets", "Snacks", "Doodles", "Secrets",
    "Grudges", "Bad Ideas", "Lost Socks", "Questionable Decisions", "Lunch",
    "Mayhem", "Nonsense", "Errands", "Mild Chaos"]
});

const RU = Object.freeze({
  determiner: ["Книга", "Тетрадь", "Папка", "Записки", "Альбом", "Сборник", "Том"],
  adjective: ["мелких", "подозрительных", "неразумных", "сырых", "запрещённых",
    "сомнительных", "аварийных", "карманных", "тайных", "крошечных", "просроченных",
    "слегка проклятых", "дружеских", "потерянных", "безумных"],
  topic: ["пакостей", "сожалений", "каракулей", "перекусов", "секретов", "обид",
    "плохих идей", "потерянных носков", "сомнительных решений", "обеда", "хаоса",
    "ерунды", "поручений", "дружбы", "мелких происшествий"]
});

function pick(list, random) {
  const index = Math.floor(random() * list.length);
  return list[Math.max(0, Math.min(list.length - 1, index))];
}

/** Build one desk name from a randomly chosen word pattern. */
export function constructDeskName({ random = Math.random, language = "en" } = {}) {
  if (String(language).toLowerCase().startsWith("ru")) {
    const words = [pick(RU.determiner, random), pick(RU.adjective, random), pick(RU.topic, random)];
    return words.join(" ");
  }
  const bank = k => pick(EN[k], random);
  const patterns = [
    () => `${bank("determiner")} ${bank("adjective")} ${bank("book")} of ${bank("topic")}`,
    () => `${bank("determiner")} ${bank("book")} of ${bank("adjective")} ${bank("topic")}`,
    () => `${bank("determiner")} ${bank("book")} of ${bank("topic")}`,
    () => `${bank("adjective")} ${bank("topic")} ${bank("book")}`,
    () => `${bank("determiner")} ${bank("adjective")} ${bank("topic")} ${bank("book")}`,
    () => `${bank("owner")} ${bank("adjective")} ${bank("book")}`,
    () => `${bank("owner")} ${bank("book")} of ${bank("topic")}`,
    () => `${bank("determiner")} ${bank("adjective")} ${bank("book")}`
  ];
  return pick(patterns, random)();
}

export function randomDeskName({ random = Math.random, language = "en" } = {}) {
  const russian = String(language).toLowerCase().startsWith("ru");
  if (random() < 0.55) {
    return pick(russian ? RU_NAMES : EN_NAMES, random);
  }
  return constructDeskName({ random, language });
}

export const __deskNames = Object.freeze({ EN_NAMES, RU_NAMES, EN, RU });
