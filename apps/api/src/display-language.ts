export function displayNameSql(language = process.env.DISPLAY_LANGUAGE ?? 'en') {
  if (language === 'original') return 'p.name';
  if (language === 'en') return 'coalesce(p.english_title, p.review_title, p.name)';
  throw new Error('DISPLAY_LANGUAGE must be en or original');
}

export const englishTitleSchema = { type: ['string', 'null'], maxLength: 256, pattern: '^[^\\u0000-\\u001f\\u007f]*$' };
