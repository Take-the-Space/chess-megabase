/**
 * Уверенные FIDE ID якорей-коллекций — зеркальная копия map `fide` из
 * scripts/players.json (источник правды, там ключи = ключи якорей; здесь —
 * канонические имена, как они лежат в meta.json, — «Фамилия,Имя» без пробела
 * после запятой). Мета-индекс не несёт fide,
 * поэтому карта статична: игроки без ID здесь просто не получают ссылку.
 *
 * Привязки проверены 2026-12-03: профиль на ratings.fide.com/<id> показывает
 * то же имя (напрямую) либо несколько независимых источников. Спорных нет;
 * у Tal ID подтвердить не удалось — его здесь нет.
 */

const FIDE_IDS: Readonly<Record<string, string>> = {
  "Adams,Michael": "400041",
  "Anand,Viswanathan": "5000017",
  "Aronian,Levon": "13300474",
  "Carlsen,Magnus": "1503014",
  "Caruana,Fabiano": "2020009",
  "Ding,Liren": "8603677",
  "Firouzja,Alireza": "12573981",
  "Gelfand,Boris": "2805677",
  "Giri,Anish": "24116068",
  "Grischuk,Alexander": "4126025",
  "Gukesh,D": "46616543",
  "Erigaisi,Arjun": "35009192",
  "Ivanchuk,Vassily": "14100010",
  "Kasparov,Gary": "4100018",
  "Kramnik,Vladimir": "4101588",
  "Leko,Peter": "703303",
  "Mamedyarov,Shahriar": "13401319",
  "Morozevich,Alexander": "4116992",
  "Nakamura,Hikaru": "2016192",
  "Nepomniachtchi,Ian": "4168119",
  "Polgar,Judit": "700070",
  "Praggnanandhaa,R": "25059530",
  "Radjabov,Teimour": "13400924",
  "Shirov,Alexei": "2209390",
  "So,Wesley": "5202213",
  "Svidler,Peter": "4102142",
  "Topalov,Veselin": "2900084",
  "Abdusattorov,Nodirbek": "14204118",
  "Karpov,Anatoly": "4100026",
  "Duda,J": "1170546",
  "Wei,Yi": "8603405",
  "Yu,Yangyi": "8603820",
  "Vachier Lagrave,Maxime": "623539",
};

/**
 * URL профиля ФИДЕ или null — ссылку не рисуем. Имя — каноническое,
 * в формате данных «Фамилия,Имя» (без пробела после запятой).
 */
export function fideProfileUrl(name: string): string | null {
  const id = FIDE_IDS[name];
  return id ? `https://ratings.fide.com/profile/${id}` : null;
}
