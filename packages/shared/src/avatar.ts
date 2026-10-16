export const avatarShapes = ['bloom', 'silk', 'flare', 'nova', 'void', 'jade'] as const;
export const avatarPalettes = ['rose-milk','peach-cream','mint-milk','aurora-pink','lilac-silk','blue-cream','jade-cream','coral-mist','lemon-mint','violet-peach','magenta-void','teal-void','amber-dusk','sky-melon','grapefruit','lavender-lime','aqua-orchid','honeydew','plum-gold','ice-berry','apricot-mint','candy-blue','raspberry-cream','spring-glow','sunset-punch','moon-pearl','seafoam-rose','blueberry-milk','mango-iris','forest-neon','cotton-candy','lime-sorbet','cherry-cola','opal-mint','peach-lilac','cyan-flame','orchid-night','pistachio-blush','lagoon-gold','vanilla-sky'] as const;
export type UserAvatarConfig = {shape:typeof avatarShapes[number];palette:typeof avatarPalettes[number];variantId:string};
// This is a configuration identifier, never an image URL or raw SVG.
export function parseUserAvatar(image?:string|null):UserAvatarConfig|null {
  if (!image || image.length > 128) return null;
  const [prefix,shape,palette,variantId,...rest]=image.split(':');
  if(prefix!=='oreo'||rest.length||!avatarShapes.includes(shape as any)||!avatarPalettes.includes(palette as any)||!variantId||!/^[a-zA-Z0-9_-]{1,64}$/.test(variantId))return null;
  return {shape,palette,variantId} as UserAvatarConfig;
}
export function serializeUserAvatar(config:UserAvatarConfig) {return `oreo:${config.shape}:${config.palette}:${config.variantId}`;}
export function defaultUserAvatar(userId:string):UserAvatarConfig {
  let hash=0;for(const char of userId)hash=(Math.imul(hash,31)+char.charCodeAt(0))>>>0;
  return {shape:avatarShapes[hash%avatarShapes.length]!,palette:avatarPalettes[(hash>>>4)%avatarPalettes.length]!,variantId:hash.toString(36)};
}
