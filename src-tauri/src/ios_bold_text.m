#import <UIKit/UIKit.h>

typedef void (*HgBoldTextCallback)(int enabled);

static HgBoldTextCallback gBoldTextCallback = NULL;

int hghubx_ios_is_bold_text_enabled(void) {
    return UIAccessibilityIsBoldTextEnabled() ? 1 : 0;
}

void hghubx_ios_observe_bold_text(HgBoldTextCallback callback) {
    gBoldTextCallback = callback;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        [[NSNotificationCenter defaultCenter]
            addObserverForName:UIAccessibilityBoldTextStatusDidChangeNotification
                        object:nil
                         queue:[NSOperationQueue mainQueue]
                    usingBlock:^(__unused NSNotification *note) {
                        HgBoldTextCallback cb = gBoldTextCallback;
                        if (cb) {
                            cb(UIAccessibilityIsBoldTextEnabled() ? 1 : 0);
                        }
                    }];
    });
}
