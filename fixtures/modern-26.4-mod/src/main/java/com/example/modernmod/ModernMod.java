package com.example.modernmod;

import net.fabricmc.api.ModInitializer;
import net.fabricmc.fabric.api.event.lifecycle.v1.ServerTickEvents;
import net.minecraft.resources.Identifier;
import net.minecraft.server.level.ServerLevel;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

public class ModernMod implements ModInitializer {
    public static final String MOD_ID = "modern-mod";
    public static final Logger LOGGER = LoggerFactory.getLogger(MOD_ID);

    @Override
    public void onInitialize() {
        ServerTickEvents.END_LEVEL_TICK.register((ServerLevel level) -> {
            LOGGER.trace("server tick");
        });
        LOGGER.info("ModernMod initialized on {}", Identifier.fromNamespaceAndPath(MOD_ID, "init"));
    }
}
