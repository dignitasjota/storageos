/**
 * Las contraseñas más usadas (de 8 o más caracteres) en las filtraciones, con
 * las habituales en español. Solo se miran al crear o cambiar una contraseña.
 */
const COMMON_PASSWORDS = new Set(
  `12345678 123456789 1234567890 87654321 123123123 11111111 00000000 88888888
  66666666 12341234 11223344 123456789a a123456789 1234qwer qwer1234 qwerty123
  qwertyuiop qwerty12 1q2w3e4r 1q2w3e4r5t 1qaz2wsx q1w2e3r4 asdfghjk asdfasdf
  zxcvbnm123 password password1 password12 password123 password1234 passw0rd
  p@ssword p@ssw0rd iloveyou iloveyou1 sunshine princess football baseball
  superman trustno1 welcome1 welcome123 abc12345 abcd1234 abcdefgh admin123
  admin1234 administrator letmein1 changeme computer internet starwars
  whatever jennifer michelle corvette mercedes liverpool chocolate
  contraseña contraseña1 contraseña123 contrasena contrasena1 contrasena123
  tequiero tequiero1 tequieromucho teamomucho barcelona realmadrid realmadrid1
  atleticomadrid valencia1 sevilla1 españa123 espana123 alejandro alejandra
  cristina123 mariposa estrella hola1234 holahola holamundo123 bienvenido
  trastero trastero1 trastero123 trasteros trasteros1 trasteros123`
    .split(/\s+/)
    .filter(Boolean),
);

export function isCommonPassword(password: string): boolean {
  return COMMON_PASSWORDS.has(password.trim().toLowerCase());
}

export const COMMON_PASSWORD_MESSAGE = 'Es una contraseña demasiado común. Elige otra.';
