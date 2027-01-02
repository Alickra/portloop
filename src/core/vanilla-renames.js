/**
 * Yarn-era vanilla class names -> Mojang-mapped 26.x class names.
 *
 * These are exact old package paths only, never common words: the modern
 * fixture imports `net.minecraft.resources.Identifier` and
 * `net.minecraft.server.level.ServerLevel`, neither of which matches anything
 * here. Shared by scan.js (PL017 reporting) and migrate.js (safe class-name
 * rewrites).
 *
 * Member renames (e.g. `world.getRegistryKey()`) are intentionally not listed:
 * they need an owning-class proof and stay in the manual checklist.
 */
export const YARN_VANILLA_CLASS_RENAMES = [
  ['net.minecraft.client.MinecraftClient', 'net.minecraft.client.Minecraft'],
  ['net.minecraft.client.option.KeyBinding', 'net.minecraft.client.KeyMapping'],
  ['net.minecraft.client.util.InputUtil', 'com.mojang.blaze3d.platform.InputConstants'],
  ['net.minecraft.client.util.math.MatrixStack', 'com.mojang.blaze3d.vertex.PoseStack'],
  ['net.minecraft.client.render.VertexConsumerProvider', 'net.minecraft.client.renderer.MultiBufferSource'],
  ['net.minecraft.client.gui.screen.Screen', 'net.minecraft.client.gui.screens.Screen'],
  ['net.minecraft.client.world.ClientWorld', 'net.minecraft.client.multiplayer.ClientLevel'],
  ['net.minecraft.client.network.ClientPlayerEntity', 'net.minecraft.client.player.LocalPlayer'],
  ['net.minecraft.item.ItemGroup', 'net.minecraft.world.item.CreativeModeTab'],
  ['net.minecraft.item.ItemStack', 'net.minecraft.world.item.ItemStack'],
  ['net.minecraft.item.Items', 'net.minecraft.world.item.Items'],
  ['net.minecraft.item.Item', 'net.minecraft.world.item.Item'],
  ['net.minecraft.server.world.ServerWorld', 'net.minecraft.server.level.ServerLevel'],
  ['net.minecraft.server.network.ServerPlayerEntity', 'net.minecraft.server.level.ServerPlayer'],
  ['net.minecraft.util.Identifier', 'net.minecraft.resources.Identifier'],
  ['net.minecraft.util.Hand', 'net.minecraft.world.InteractionHand'],
  ['net.minecraft.util.Formatting', 'net.minecraft.ChatFormatting'],
  ['net.minecraft.util.math.BlockPos', 'net.minecraft.core.BlockPos'],
  ['net.minecraft.util.math.MathHelper', 'net.minecraft.util.Mth'],
  ['net.minecraft.util.math.Vec3d', 'net.minecraft.world.phys.Vec3'],
  ['net.minecraft.text.Text', 'net.minecraft.network.chat.Component'],
  ['net.minecraft.text.MutableText', 'net.minecraft.network.chat.MutableComponent'],
  ['net.minecraft.entity.Entity', 'net.minecraft.world.entity.Entity'],
  ['net.minecraft.entity.LivingEntity', 'net.minecraft.world.entity.LivingEntity'],
  ['net.minecraft.entity.player.PlayerEntity', 'net.minecraft.world.entity.player.Player'],
  ['net.minecraft.block.Block', 'net.minecraft.world.level.block.Block'],
  ['net.minecraft.block.entity.BlockEntity', 'net.minecraft.world.level.block.entity.BlockEntity'],
  ['net.minecraft.world.World', 'net.minecraft.world.level.Level'],
  ['net.minecraft.registry.Registries', 'net.minecraft.core.registries.BuiltInRegistries'],
  ['net.minecraft.registry.Registry', 'net.minecraft.core.Registry'],
  ['net.minecraft.util.registry.Registry', 'net.minecraft.core.Registry'],
  ['net.minecraft.sound.SoundEvent', 'net.minecraft.sounds.SoundEvent'],
];
