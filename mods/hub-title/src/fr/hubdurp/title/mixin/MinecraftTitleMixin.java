package fr.hubdurp.title.mixin;

import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;

import net.minecraft.client.Minecraft;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

/**
 * Titre de la fenetre de jeu fixe par le launcher du HUB.
 *
 * Minecraft compose son titre lui-meme (« Minecraft* 26.3 - Multijoueur ») et le
 * recalcule a chaque changement d'etat : aucun argument de lancement ne le
 * remplace. Le launcher passe donc le titre voulu en propriete systeme, encode
 * en URL pour que les accents traversent la ligne de commande de Windows.
 *
 * Sans propriete, rien ne change : le mod reste inerte hors du launcher.
 */
@Mixin(Minecraft.class)
public abstract class MinecraftTitleMixin {
    private static final String HUB_TITLE = decode(System.getProperty("hubdurp.windowTitle"));

    @Inject(method = "createTitle", at = @At("HEAD"), cancellable = true)
    private void hubdurp$createTitle(CallbackInfoReturnable<String> cir) {
        if (HUB_TITLE != null) cir.setReturnValue(HUB_TITLE);
    }

    private static String decode(String raw) {
        if (raw == null || raw.isBlank()) return null;
        try {
            return URLDecoder.decode(raw, StandardCharsets.UTF_8);
        } catch (IllegalArgumentException e) {
            return raw;
        }
    }
}
