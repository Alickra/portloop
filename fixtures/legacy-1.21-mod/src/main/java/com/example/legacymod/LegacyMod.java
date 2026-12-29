package com.example.legacymod;

import net.fabricmc.api.ModInitializer;
import net.fabricmc.fabric.api.client.event.lifecycle.v1.ClientTickEvents;
import net.fabricmc.fabric.api.client.itemgroup.v1.FabricCreativeInventoryScreen;
import net.fabricmc.fabric.api.event.lifecycle.v1.ServerTickEvents;
import net.minecraft.item.ItemGroup;
import net.minecraft.item.ItemStack;
import net.minecraft.item.Items;
import net.minecraft.server.world.ServerWorld;
import net.minecraft.util.Identifier;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

public class LegacyMod implements ModInitializer {
    public static final String MOD_ID = "legacy-mod";
    public static final Logger LOGGER = LoggerFactory.getLogger(MOD_ID);

    @Override
    public void onInitialize() {
        // Old Yarn-era Fabric API lifecycle names (renamed in 26.1).
        ClientTickEvents.END_WORLD_TICK.register(world -> {
            if (world.getTime() % 20 == 0) {
                LOGGER.debug("Legacy tick in world {}", world.getRegistryKey().getValue());
            }
        });
        ServerTickEvents.END_WORLD_TICK.register((ServerWorld world) -> {
            LOGGER.trace("server tick");
        });
        LOGGER.info("LegacyMod initialized on {}", new Identifier(MOD_ID, "init"));
    }

    /**
     * Example helper that still uses an old ItemGroup API reference.
     */
    public static ItemGroup createGroup() {
        return new ItemGroup.Builder(ItemGroup.Row.TOP, 0)
                .displayName(net.minecraft.text.Text.literal("Legacy"))
                .icon(() -> new ItemStack(Items.STICK))
                .build();
    }

    public static boolean isCreativeScreenOpen() {
        return FabricCreativeInventoryScreen.getInstance() != null;
    }
}
