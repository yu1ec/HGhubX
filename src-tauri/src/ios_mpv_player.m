#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>
#import <QuartzCore/QuartzCore.h>
#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>
#import <math.h>
#import <stdatomic.h>
#import <stdint.h>
#import <stdlib.h>
#import <string.h>

// Minimal libmpv 2 C ABI declarations matching mpv/client.h (API major 2).
// Linked statically against the LGPLv2.1+ MPVKit Swift Package product (`MPVKit`)
// at Xcode final app link time — never MPVKit-GPL.
typedef struct mpv_handle mpv_handle;

enum {
    HG_MPV_FORMAT_NONE = 0,
    HG_MPV_FORMAT_STRING = 1,
    HG_MPV_FORMAT_FLAG = 3,
    HG_MPV_FORMAT_INT64 = 4,
    HG_MPV_FORMAT_DOUBLE = 5,
};

enum {
    HG_MPV_EVENT_NONE = 0,
    HG_MPV_EVENT_SHUTDOWN = 1,
    HG_MPV_EVENT_START_FILE = 6,
    HG_MPV_EVENT_END_FILE = 7,
    HG_MPV_EVENT_FILE_LOADED = 8,
};

enum {
    HG_MPV_END_FILE_REASON_EOF = 0,
    HG_MPV_END_FILE_REASON_STOP = 2,
    HG_MPV_END_FILE_REASON_QUIT = 3,
    HG_MPV_END_FILE_REASON_ERROR = 4,
};

typedef struct hg_mpv_event_end_file {
    int reason;
    int error;
    int64_t playlist_entry_id;
    int64_t playlist_insert_id;
    int playlist_insert_num_entries;
} hg_mpv_event_end_file;

typedef struct hg_mpv_event {
    int event_id;
    int error;
    uint64_t reply_userdata;
    void *data;
} hg_mpv_event;

extern unsigned long mpv_client_api_version(void);
extern mpv_handle *mpv_create(void);
extern int mpv_set_option(mpv_handle *ctx, const char *name, int format, void *data);
extern int mpv_set_option_string(mpv_handle *ctx, const char *name, const char *data);
extern int mpv_initialize(mpv_handle *ctx);
extern void mpv_terminate_destroy(mpv_handle *ctx);
extern int mpv_command(mpv_handle *ctx, const char **args);
extern int mpv_set_property(mpv_handle *ctx, const char *name, int format, void *data);
extern int mpv_set_property_string(mpv_handle *ctx, const char *name, const char *data);
extern int mpv_get_property(mpv_handle *ctx, const char *name, int format, void *data);
extern char *mpv_get_property_string(mpv_handle *ctx, const char *name);
extern void mpv_free(void *data);
extern hg_mpv_event *mpv_wait_event(mpv_handle *ctx, double timeout);

extern void hghubx_ios_media_set_in_process_player(int active);
extern int hghubx_ios_media_allows_background_audio(void);
extern void hghubx_ios_media_ensure_playback_for_in_process_player(int muted);

typedef void (*HGIosNativePipCallback)(int active, int dismissed);

static __weak WKWebView *gBoundWebView = nil;
static HGIosNativePipCallback gPipCallback = NULL;
static _Atomic int gUnderlayActive = 0;
static dispatch_queue_t gDestroyQueue = nil;

static BOOL gSavedTransparency = NO;
static __weak WKWebView *gTransparentWebView = nil;
static UIColor *gSavedWebBg = nil;
static UIColor *gSavedScrollBg = nil;

static dispatch_queue_t hg_destroy_queue(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        gDestroyQueue = dispatch_queue_create("com.hghubx.ios.mpv-destroy", DISPATCH_QUEUE_SERIAL);
    });
    return gDestroyQueue;
}

static void hg_apply_webview_transparency(WKWebView *webView) {
    if (webView == nil) return;
    if (!gSavedTransparency || gTransparentWebView != webView) {
        gTransparentWebView = webView;
        gSavedWebBg = webView.backgroundColor;
        gSavedScrollBg = webView.scrollView.backgroundColor;
        gSavedTransparency = YES;
    }
    atomic_store(&gUnderlayActive, 1);
    webView.opaque = NO;
    webView.backgroundColor = [UIColor clearColor];
    webView.scrollView.opaque = NO;
    webView.scrollView.backgroundColor = [UIColor clearColor];
}

static void hg_restore_webview_transparency(WKWebView *webView) {
    atomic_store(&gUnderlayActive, 0);
    WKWebView *target = webView ?: gTransparentWebView;
    if (target != nil && gSavedTransparency && (gTransparentWebView == target || gTransparentWebView == nil)) {
        UIColor *fallback = [UIColor colorWithRed:(7.0 / 255.0) green:(18.0 / 255.0) blue:(24.0 / 255.0) alpha:1.0];
        target.backgroundColor = gSavedWebBg ?: fallback;
        target.opaque = YES;
        target.scrollView.backgroundColor = gSavedScrollBg ?: target.backgroundColor;
        target.scrollView.opaque = YES;
    }
    gSavedTransparency = NO;
    gTransparentWebView = nil;
    gSavedWebBg = nil;
    gSavedScrollBg = nil;
}

static char *hg_json_cstr(id obj) {
    if (obj == nil) return NULL;
    NSError *err = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:obj options:0 error:&err];
    if (data == nil || err != nil) return NULL;
    char *buf = (char *)malloc(data.length + 1);
    if (buf == NULL) return NULL;
    memcpy(buf, data.bytes, data.length);
    buf[data.length] = '\0';
    return buf;
}

static const char *hg_hwdec_for_mode(int mode) {
    if (mode == 2) return "no";
    if (mode == 1) return "videotoolbox-copy";
    return "videotoolbox";
}

static NSString *hg_decoder_mode_label(int mode) {
    if (mode == 2) return @"sw";
    if (mode == 1) return @"hw-copy";
    return @"auto";
}

// Guard against MoltenVK setting drawableSize to 1x1 during present completion
// (mpv-player/mpv#13651) and dispatch EDR updates asynchronously to avoid
// render-thread <-> main-thread deadlocks on teardown.
@interface HGMetalLayer : CAMetalLayer
@end

@implementation HGMetalLayer

- (void)setDrawableSize:(CGSize)drawableSize {
    if ((int)drawableSize.width > 1 && (int)drawableSize.height > 1) {
        [super setDrawableSize:drawableSize];
    }
}

- (void)setWantsExtendedDynamicRangeContent:(BOOL)wantsExtendedDynamicRangeContent {
    if ([NSThread isMainThread]) {
        [super setWantsExtendedDynamicRangeContent:wantsExtendedDynamicRangeContent];
    } else {
        dispatch_async(dispatch_get_main_queue(), ^{
            [super setWantsExtendedDynamicRangeContent:wantsExtendedDynamicRangeContent];
        });
    }
}

@end

@interface HGMpvPlayback : NSObject
@property (nonatomic, copy) NSString *session;
@property (nonatomic, copy) NSString *protocol;
@property (nonatomic, assign) BOOL isFlv;
@property (nonatomic, weak) WKWebView *webView;
@property (nonatomic, strong) UIView *containerView;
@property (nonatomic, strong) HGMetalLayer *metalLayer;
@property (nonatomic, assign) mpv_handle *mpv;
@property (nonatomic, strong) NSArray<id<NSObject>> *observers;
@property (nonatomic, assign) BOOL hasRect;
@property (nonatomic, assign) double rectX;
@property (nonatomic, assign) double rectY;
@property (nonatomic, assign) double rectW;
@property (nonatomic, assign) double rectH;
@property (nonatomic, assign) int fitMode;
@property (nonatomic, assign) int rotationDeg;
@property (nonatomic, assign) int decoderMode;
@property (nonatomic, assign) BOOL wantPlay;
@property (nonatomic, assign) float desiredRate;
@property (nonatomic, assign) float desiredVolume;
@property (nonatomic, assign) BOOL desiredMuted;
@property (nonatomic, assign) BOOL loaded;
@property (nonatomic, assign) BOOL reachedEnd;
@property (nonatomic, assign) BOOL failed;
@property (nonatomic, assign) BOOL released;

- (instancetype)initWithSession:(NSString *)session url:(NSString *)urlStr decoderMode:(int)mode webView:(WKWebView *)webView;
- (void)applyLayout;
- (void)setRectX:(double)x y:(double)y w:(double)w h:(double)h;
- (void)setFit:(int)fit;
- (void)setRotation:(int)deg;
- (void)play;
- (void)pause;
- (void)seekTo:(double)seconds;
- (void)setVolumeValue:(double)vol;
- (void)setRateValue:(double)rate;
- (BOOL)setDecoderModeValue:(int)mode;
- (NSDictionary *)tracksDict;
- (BOOL)selectTrackSubtitle:(BOOL)isSubtitle trackId:(int)trackId;
- (NSDictionary *)statusDict;
- (NSDictionary *)statsDict;
- (void)releasePlayback;
@end

@implementation HGMpvPlayback

- (instancetype)initWithSession:(NSString *)session url:(NSString *)urlStr decoderMode:(int)mode webView:(WKWebView *)webView {
    self = [super init];
    if (!self) return nil;

    if ((mpv_client_api_version() >> 16) != 2) {
        return nil;
    }
    UIView *superview = webView.superview;
    if (webView == nil || superview == nil || urlStr.length == 0) {
        return nil;
    }
    const char *urlUtf8 = [urlStr UTF8String];
    if (urlUtf8 == NULL) {
        return nil;
    }

    _session = [session copy];
    if ([urlStr rangeOfString:@"/flv?"].location != NSNotFound) {
        _protocol = @"flv";
        _isFlv = YES;
    } else if ([urlStr rangeOfString:@"/hls?"].location != NSNotFound) {
        _protocol = @"hls";
        _isFlv = NO;
    } else {
        _protocol = @"direct";
        _isFlv = NO;
    }
    _webView = webView;
    _decoderMode = (mode == 1 || mode == 2) ? mode : 0;
    _desiredRate = 1.0f;
    _desiredVolume = 1.0f;
    _desiredMuted = NO;
    _fitMode = 0;
    _rotationDeg = 0;

    UIView *container = [[UIView alloc] initWithFrame:CGRectMake(0.0, 0.0, 2.0, 2.0)];
    container.backgroundColor = [UIColor blackColor];
    container.clipsToBounds = YES;
    container.userInteractionEnabled = NO;
    container.alpha = 0.0;
    container.accessibilityElementsHidden = YES;

    HGMetalLayer *layer = [HGMetalLayer layer];
    layer.backgroundColor = [UIColor blackColor].CGColor;
    layer.framebufferOnly = YES;
    CGFloat scale = [UIScreen mainScreen].nativeScale;
    if (!isfinite(scale) || scale <= 0.0) scale = 2.0;
    layer.contentsScale = scale;
    layer.frame = container.bounds;
    layer.drawableSize = CGSizeMake(2.0 * scale, 2.0 * scale);
    [container.layer addSublayer:layer];
    [superview insertSubview:container belowSubview:webView];

    mpv_handle *ctx = mpv_create();
    if (ctx == NULL) {
        [layer removeFromSuperlayer];
        [container removeFromSuperview];
        return nil;
    }

    int64_t wid = (int64_t)(uintptr_t)(__bridge void *)layer;
    BOOL ok = (mpv_set_option(ctx, "wid", HG_MPV_FORMAT_INT64, &wid) >= 0);

    const char *opts[][2] = {
        {"config", "no"},
        {"use-filedir-conf", "no"},
        {"terminal", "no"},
        {"msg-level", "all=no"},
        {"input-default-bindings", "no"},
        {"input-vo-keyboard", "no"},
        {"resume-playback", "no"},
        {"save-position-on-quit", "no"},
        {"autoload-files", "no"},
        {"sub-auto", "no"},
        {"audio-file-auto", "no"},
        {"sid", "no"},
        {"secondary-sid", "no"},
        {"sub-visibility", "yes"},
        {"embeddedfonts", "no"},
        {"audio-display", "no"},
        {"ordered-chapters", "no"},
        {"osd-level", "0"},
        {"video-rotate", "no"},
        {"vo", "gpu-next"},
        {"gpu-api", "vulkan"},
        {"gpu-context", "moltenvk"},
        {"hwdec", hg_hwdec_for_mode(_decoderMode)},
        {"hwdec-codecs", "all"},
        {"audio-channels", "auto-safe"},
        {"demuxer", "+lavf"},
        {"demuxer-lavf-o", "protocol_whitelist=%20%http,tcp,crypto,data,allowed_extensions=ALL,enable_drefs=0,use_absolute_path=0"},
        {"cache", "yes"},
        {"demuxer-max-bytes", "67108864"},
        {"demuxer-max-back-bytes", "16777216"},
        {"demuxer-readahead-secs", "45"},
        {"keep-open", "yes"},
        {"keep-open-pause", "yes"},
        {"pause", "yes"},
    };
    size_t optCount = sizeof(opts) / sizeof(opts[0]);
    for (size_t i = 0; ok && i < optCount; i++) {
        if (mpv_set_option_string(ctx, opts[i][0], opts[i][1]) < 0) {
            ok = NO;
        }
    }
    if (ok) {
        // Never send 127.0.0.1 loopback traffic through a system proxy.
        mpv_set_option_string(ctx, "http-proxy", "");
        mpv_set_option_string(ctx, "stream-lavf-o", "reconnect=1,reconnect_streamed=1,reconnect_delay_max=5");
        const char *optionalOff[] = {
            "load-scripts", "ytdl", "osc", "load-stats-overlay", "load-console",
            "load-auto-profiles", "load-select", "load-positioning", "load-commands",
            "load-context-menu", "cover-art-auto", "load-unsafe-playlists",
        };
        size_t offCount = sizeof(optionalOff) / sizeof(optionalOff[0]);
        for (size_t i = 0; i < offCount; i++) {
            int code = mpv_set_option_string(ctx, optionalOff[i], "no");
            if (code < 0 && code != -5) {
                ok = NO;
                break;
            }
        }
    }
    if (ok && mpv_initialize(ctx) < 0) {
        ok = NO;
    }
    if (ok) {
        const char *cmd[] = {"loadfile", urlUtf8, "replace", NULL};
        if (mpv_command(ctx, cmd) < 0) {
            ok = NO;
        }
    }
    if (!ok) {
        [layer removeFromSuperlayer];
        [container removeFromSuperview];
        dispatch_async(hg_destroy_queue(), ^{
            mpv_terminate_destroy(ctx);
            dispatch_async(dispatch_get_main_queue(), ^{
                (void)layer;
            });
        });
        return nil;
    }

    _containerView = container;
    _metalLayer = layer;
    _mpv = ctx;

    __weak HGMpvPlayback *weakSelf = self;
    NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
    id<NSObject> obsBg = [nc addObserverForName:UIApplicationDidEnterBackgroundNotification
                                         object:nil
                                          queue:[NSOperationQueue mainQueue]
                                     usingBlock:^(NSNotification *note) {
                                         (void)note;
                                         HGMpvPlayback *strong = weakSelf;
                                         if (!strong || strong.released || strong.mpv == NULL) return;
                                         // iOS terminates processes that submit Metal GPU work in background.
                                         // Disable video output immediately; keep audio alive when permitted.
                                         mpv_set_property_string(strong.mpv, "vid", "no");
                                         if (!(strong.wantPlay && !strong.desiredMuted && hghubx_ios_media_allows_background_audio())) {
                                             int p = 1;
                                             mpv_set_property(strong.mpv, "pause", HG_MPV_FORMAT_FLAG, &p);
                                         }
                                     }];
    id<NSObject> obsFg = [nc addObserverForName:UIApplicationWillEnterForegroundNotification
                                         object:nil
                                          queue:[NSOperationQueue mainQueue]
                                     usingBlock:^(NSNotification *note) {
                                         (void)note;
                                         HGMpvPlayback *strong = weakSelf;
                                         if (!strong || strong.released || strong.mpv == NULL) return;
                                         mpv_set_property_string(strong.mpv, "vid", "auto");
                                         [strong applyLayout];
                                     }];
    _observers = @[obsBg, obsFg];

    hghubx_ios_media_set_in_process_player(1);
    return self;
}

- (void)drainEvents {
    if (self.released || self.mpv == NULL) return;
    for (int i = 0; i < 64; i++) {
        hg_mpv_event *ev = mpv_wait_event(self.mpv, 0.0);
        if (ev == NULL || ev->event_id == HG_MPV_EVENT_NONE) {
            break;
        }
        if (ev->event_id == HG_MPV_EVENT_FILE_LOADED) {
            self.loaded = YES;
            self.reachedEnd = NO;
        } else if (ev->event_id == HG_MPV_EVENT_END_FILE) {
            hg_mpv_event_end_file *ef = (hg_mpv_event_end_file *)ev->data;
            if (ef != NULL && ef->reason == HG_MPV_END_FILE_REASON_ERROR) {
                self.failed = YES;
                self.wantPlay = NO;
            } else if (ef != NULL && ef->reason == HG_MPV_END_FILE_REASON_EOF) {
                self.reachedEnd = YES;
                self.wantPlay = NO;
            }
        } else if (ev->event_id == HG_MPV_EVENT_SHUTDOWN) {
            self.failed = YES;
            self.wantPlay = NO;
        }
    }
}

- (double)doubleProp:(const char *)name {
    if (self.released || self.mpv == NULL) return -1.0;
    double val = 0.0;
    int rc = mpv_get_property(self.mpv, name, HG_MPV_FORMAT_DOUBLE, &val);
    if (rc < 0 || !isfinite(val)) return -1.0;
    return val;
}

- (BOOL)flagProp:(const char *)name fallback:(BOOL)fallback {
    if (self.released || self.mpv == NULL) return fallback;
    int val = 0;
    int rc = mpv_get_property(self.mpv, name, HG_MPV_FORMAT_FLAG, &val);
    if (rc < 0) return fallback;
    return val != 0;
}

- (NSString *)stringProp:(const char *)name {
    if (self.released || self.mpv == NULL) return @"";
    char *raw = mpv_get_property_string(self.mpv, name);
    if (raw == NULL) return @"";
    size_t len = strnlen(raw, 512);
    NSString *out = [[NSString alloc] initWithBytes:raw length:len encoding:NSUTF8StringEncoding];
    mpv_free(raw);
    return out ?: @"";
}

- (void)applyLayout {
    if (self.released || !self.hasRect) return;
    WKWebView *webView = self.webView;
    UIView *superview = webView.superview;
    if (webView == nil || superview == nil) return;

    CGRect webFrame = webView.frame;
    CGFloat w = webFrame.size.width;
    CGFloat h = webFrame.size.height;
    if (w <= 0.0 || h <= 0.0) {
        self.containerView.alpha = 0.0;
        return;
    }

    CGFloat left = self.rectX * w;
    CGFloat top = self.rectY * h;
    CGFloat right = fmin(1.0, self.rectX + self.rectW) * w;
    CGFloat bottom = fmin(1.0, self.rectY + self.rectH) * h;
    CGFloat boxW = right - left;
    CGFloat boxH = bottom - top;

    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    if (boxW <= 1.0 || boxH <= 1.0) {
        self.containerView.alpha = 0.0;
    } else {
        CGFloat scale = self.metalLayer.contentsScale;
        if (!isfinite(scale) || scale <= 0.0) scale = 2.0;
        self.containerView.alpha = 1.0;
        self.containerView.frame = CGRectMake(webFrame.origin.x + left, webFrame.origin.y + top, boxW, boxH);
        self.metalLayer.position = CGPointMake(boxW * 0.5, boxH * 0.5);
        if (self.rotationDeg == 90) {
            self.metalLayer.bounds = CGRectMake(0.0, 0.0, boxH, boxW);
            self.metalLayer.transform = CATransform3DMakeRotation((CGFloat)M_PI_2, 0.0, 0.0, 1.0);
            self.metalLayer.drawableSize = CGSizeMake(round(boxH * scale), round(boxW * scale));
        } else {
            self.metalLayer.transform = CATransform3DIdentity;
            self.metalLayer.bounds = CGRectMake(0.0, 0.0, boxW, boxH);
            self.metalLayer.drawableSize = CGSizeMake(round(boxW * scale), round(boxH * scale));
        }
    }
    [CATransaction commit];
}

- (void)setRectX:(double)x y:(double)y w:(double)w h:(double)h {
    if (self.released) return;
    if (!self.hasRect) {
        hg_apply_webview_transparency(self.webView);
        self.hasRect = YES;
    }
    self.rectX = x;
    self.rectY = y;
    self.rectW = w;
    self.rectH = h;
    [self applyLayout];
}

- (void)setFit:(int)fit {
    if (self.released || self.mpv == NULL) return;
    self.fitMode = fit;
    if (fit == 1) {
        // Cover: keep aspect, crop overflow via panscan=1.
        double ps = 1.0;
        mpv_set_property_string(self.mpv, "keepaspect", "yes");
        mpv_set_property(self.mpv, "panscan", HG_MPV_FORMAT_DOUBLE, &ps);
    } else if (fit == 2) {
        // Fill: stretch to container bounds.
        double ps = 0.0;
        mpv_set_property(self.mpv, "panscan", HG_MPV_FORMAT_DOUBLE, &ps);
        mpv_set_property_string(self.mpv, "keepaspect", "no");
    } else {
        // Contain: fit full frame preserving aspect ratio.
        double ps = 0.0;
        mpv_set_property_string(self.mpv, "keepaspect", "yes");
        mpv_set_property(self.mpv, "panscan", HG_MPV_FORMAT_DOUBLE, &ps);
    }
}

- (void)setRotation:(int)deg {
    int normalized = (deg == 90) ? 90 : 0;
    if (self.rotationDeg == normalized) return;
    self.rotationDeg = normalized;
    [self applyLayout];
}

- (void)play {
    if (self.released || self.failed || self.mpv == NULL) return;
    [self drainEvents];
    if (!self.isFlv && (self.reachedEnd || [self flagProp:"eof-reached" fallback:NO])) {
        self.reachedEnd = NO;
        const char *cmd[] = {"seek", "0", "absolute+exact", NULL};
        mpv_command(self.mpv, cmd);
    }
    self.wantPlay = YES;
    hghubx_ios_media_ensure_playback_for_in_process_player(self.desiredMuted ? 1 : 0);
    int paused = 0;
    mpv_set_property(self.mpv, "pause", HG_MPV_FORMAT_FLAG, &paused);
}

- (void)pause {
    if (self.released || self.mpv == NULL) return;
    self.wantPlay = NO;
    int paused = 1;
    mpv_set_property(self.mpv, "pause", HG_MPV_FORMAT_FLAG, &paused);
}

- (void)seekTo:(double)seconds {
    if (self.released || self.failed || self.isFlv || self.mpv == NULL) return;
    double dur = [self doubleProp:"duration"];
    double target = fmax(0.0, seconds);
    if (dur > 0.15) {
        target = fmin(target, dur - 0.15);
    }
    self.reachedEnd = NO;
    char buf[64];
    snprintf(buf, sizeof(buf), "%.6f", target);
    const char *cmd[] = {"seek", buf, "absolute+exact", NULL};
    mpv_command(self.mpv, cmd);
}

- (void)setVolumeValue:(double)vol {
    if (self.released || self.mpv == NULL) return;
    double clamped = fmax(0.0, fmin(1.0, vol));
    BOOL nowMuted = (clamped <= 0.0001);
    self.desiredVolume = (float)clamped;
    self.desiredMuted = nowMuted;
    // In-process libmpv AudioUnit mute/volume never tears down AVAudioSession.
    int muteFlag = nowMuted ? 1 : 0;
    mpv_set_property(self.mpv, "mute", HG_MPV_FORMAT_FLAG, &muteFlag);
    double pct = nowMuted ? 0.0 : clamped * 100.0;
    mpv_set_property(self.mpv, "volume", HG_MPV_FORMAT_DOUBLE, &pct);
    if (!nowMuted && self.wantPlay) {
        hghubx_ios_media_ensure_playback_for_in_process_player(0);
    }
}

- (void)setRateValue:(double)rate {
    if (self.released || self.mpv == NULL) return;
    double clamped = fmax(0.1, fmin(8.0, rate));
    self.desiredRate = (float)clamped;
    mpv_set_property(self.mpv, "speed", HG_MPV_FORMAT_DOUBLE, &clamped);
}

- (BOOL)setDecoderModeValue:(int)mode {
    if (self.released || self.failed || self.mpv == NULL) return NO;
    int normalized = (mode == 1 || mode == 2) ? mode : 0;
    const char *val = hg_hwdec_for_mode(normalized);
    if (mpv_set_property_string(self.mpv, "hwdec", val) < 0) {
        return NO;
    }
    self.decoderMode = normalized;
    return YES;
}

- (NSDictionary *)tracksDict {
    [self drainEvents];
    NSMutableArray *audio = [NSMutableArray array];
    NSMutableArray *subtitles = [NSMutableArray array];
    NSMutableArray *chapters = [NSMutableArray array];

    double trackCountD = [self doubleProp:"track-list/count"];
    int trackCount = (trackCountD > 0.0) ? (int)fmin(256.0, floor(trackCountD)) : 0;
    for (int i = 0; i < trackCount; i++) {
        char prop[96];
        snprintf(prop, sizeof(prop), "track-list/%d/type", i);
        NSString *kind = [self stringProp:prop];
        BOOL isAudio = [kind isEqualToString:@"audio"];
        BOOL isSub = [kind isEqualToString:@"sub"];
        if (!isAudio && !isSub) continue;

        snprintf(prop, sizeof(prop), "track-list/%d/external", i);
        if ([self flagProp:prop fallback:NO]) continue;

        snprintf(prop, sizeof(prop), "track-list/%d/id", i);
        double idVal = [self doubleProp:prop];
        if (idVal < 1.0) continue;

        snprintf(prop, sizeof(prop), "track-list/%d/title", i);
        NSString *title = [self stringProp:prop];
        snprintf(prop, sizeof(prop), "track-list/%d/lang", i);
        NSString *lang = [self stringProp:prop];
        snprintf(prop, sizeof(prop), "track-list/%d/selected", i);
        BOOL selected = [self flagProp:prop fallback:NO];

        NSDictionary *entry = @{
            @"id": @((int)llround(idVal)),
            @"title": title ?: @"",
            @"language": lang ?: @"",
            @"selected": @(selected),
        };
        if (isAudio) {
            [audio addObject:entry];
        } else {
            [subtitles addObject:entry];
        }
    }

    double chCountD = [self doubleProp:"chapter-list/count"];
    int chCount = (chCountD > 0.0) ? (int)fmin(256.0, floor(chCountD)) : 0;
    for (int i = 0; i < chCount; i++) {
        char prop[96];
        snprintf(prop, sizeof(prop), "chapter-list/%d/time", i);
        double t = [self doubleProp:prop];
        if (t < 0.0) continue;
        snprintf(prop, sizeof(prop), "chapter-list/%d/title", i);
        NSString *title = [self stringProp:prop];
        [chapters addObject:@{
            @"title": title ?: @"",
            @"time": @(t),
        }];
    }

    return @{
        @"audio": audio,
        @"subtitles": subtitles,
        @"chapters": chapters,
    };
}

- (BOOL)selectTrackSubtitle:(BOOL)isSubtitle trackId:(int)trackId {
    if (self.released || self.failed || self.mpv == NULL) return NO;
    const char *prop = isSubtitle ? "sid" : "aid";
    if (isSubtitle && trackId == -1) {
        return mpv_set_property_string(self.mpv, prop, "no") >= 0;
    }
    if (trackId < 1) return NO;
    char buf[32];
    snprintf(buf, sizeof(buf), "%d", trackId);
    return mpv_set_property_string(self.mpv, prop, buf) >= 0;
}

- (NSDictionary *)statusDict {
    [self drainEvents];
    double timeSecs = [self doubleProp:"time-pos"];
    if (timeSecs < 0.0) timeSecs = 0.0;
    double durSecs = [self doubleProp:"duration"];
    if (durSecs < 0.0) durSecs = 0.0;
    double dwidth = [self doubleProp:"dwidth"];
    double dheight = [self doubleProp:"dheight"];
    int width = (dwidth > 0.0) ? (int)llround(dwidth) : 0;
    int height = (dheight > 0.0) ? (int)llround(dheight) : 0;
    BOOL eof = self.reachedEnd || [self flagProp:"eof-reached" fallback:NO];
    BOOL paused = !self.wantPlay || [self flagProp:"pause" fallback:YES] || eof || self.failed;
    BOOL ready = self.loaded && !self.failed;
    BOOL live = self.isFlv || (ready && durSecs <= 0.0 && [self flagProp:"demuxer-via-network" fallback:NO]);

    return @{
        @"time": @(timeSecs),
        @"duration": @(live ? 0.0 : durSecs),
        @"paused": @(paused),
        @"ended": @(eof),
        @"ready": @(ready),
        @"error": @(self.failed),
        @"width": @(width),
        @"height": @(height),
        @"live": @(live),
    };
}

- (NSDictionary *)statsDict {
    [self drainEvents];
    NSString *hwCurrent = [self stringProp:"hwdec-current"];
    BOOL hardware = (hwCurrent.length > 0 && ![hwCurrent isEqualToString:@"no"]);
    NSString *decoder = hardware ? hwCurrent : @"sw";

    NSString *videoCodec = [self stringProp:"video-codec"];
    NSString *audioCodec = [self stringProp:"audio-codec-name"];
    if (audioCodec.length == 0) {
        audioCodec = [self stringProp:"audio-codec"];
    }
    double dwidth = [self doubleProp:"dwidth"];
    double dheight = [self doubleProp:"dheight"];
    double fps = [self doubleProp:"estimated-vf-fps"];
    if (fps <= 0.0) fps = [self doubleProp:"container-fps"];
    if (fps < 0.0) fps = 0.0;

    double dropVo = [self doubleProp:"frame-drop-count"];
    double dropDec = [self doubleProp:"decoder-frame-drop-count"];
    long long dropped = (dropVo > 0.0 ? (long long)llround(dropVo) : 0)
        + (dropDec > 0.0 ? (long long)llround(dropDec) : 0);

    double buffered = [self doubleProp:"demuxer-cache-duration"];
    if (buffered < 0.0) buffered = 0.0;

    NSString *primaries = [self stringProp:"video-params/primaries"];
    NSString *gamma = [self stringProp:"video-params/gamma"];
    NSString *colorSpace = @"";
    if (primaries.length > 0 && gamma.length > 0) {
        colorSpace = [NSString stringWithFormat:@"%@ / %@", primaries, gamma];
    } else if (primaries.length > 0) {
        colorSpace = primaries;
    } else if (gamma.length > 0) {
        colorSpace = gamma;
    }

    return @{
        @"engine": @"mpv",
        @"decoderMode": hg_decoder_mode_label(self.decoderMode),
        @"hardware": @(hardware),
        @"decoder": decoder,
        @"videoCodec": videoCodec ?: @"",
        @"audioCodec": audioCodec ?: @"",
        @"width": @((int)llround(fmax(0.0, dwidth))),
        @"height": @((int)llround(fmax(0.0, dheight))),
        @"fps": @(round(fps * 10.0) / 10.0),
        @"droppedFrames": @(dropped),
        @"bufferedSecs": @(round(buffered * 10.0) / 10.0),
        @"colorSpace": colorSpace,
        @"protocol": self.protocol ?: @"direct",
    };
}

- (void)releasePlayback {
    if (self.released) return;
    self.released = YES;
    self.wantPlay = NO;

    NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
    for (id<NSObject> obs in self.observers) {
        [nc removeObserver:obs];
    }
    self.observers = nil;

    mpv_handle *ctx = self.mpv;
    self.mpv = NULL;
    HGMetalLayer *retainedLayer = self.metalLayer;
    self.metalLayer = nil;

    if (ctx != NULL) {
        int paused = 1;
        mpv_set_property(ctx, "pause", HG_MPV_FORMAT_FLAG, &paused);
        mpv_set_property_string(ctx, "vid", "no");
    }

    [retainedLayer removeFromSuperlayer];
    [self.containerView removeFromSuperview];
    self.containerView = nil;

    hghubx_ios_media_set_in_process_player(0);
    if (self.hasRect) {
        hg_restore_webview_transparency(self.webView);
    }

    if (ctx != NULL) {
        // Terminate mpv off the main thread while retaining CAMetalLayer until
        // MoltenVK finishes unwinding its VkSurface.
        dispatch_async(hg_destroy_queue(), ^{
            mpv_terminate_destroy(ctx);
            dispatch_async(dispatch_get_main_queue(), ^{
                (void)retainedLayer;
            });
        });
    }
}

@end

static HGMpvPlayback *gActivePlayback = nil;

void hghubx_ios_native_player_bind_webview(void *webview_ptr) {
    if (webview_ptr == NULL) return;
    UIView *view = (__bridge UIView *)webview_ptr;
    if ([view isKindOfClass:[WKWebView class]]) {
        gBoundWebView = (WKWebView *)view;
    }
}

void hghubx_ios_native_player_install_pip_callback(HGIosNativePipCallback cb) {
    gPipCallback = cb;
}

int hghubx_ios_native_player_is_underlay_active(void) {
    return atomic_load(&gUnderlayActive);
}

void hghubx_ios_native_player_relayout(void) {
    if ([NSThread isMainThread]) {
        [gActivePlayback applyLayout];
    } else {
        dispatch_async(dispatch_get_main_queue(), ^{
            [gActivePlayback applyLayout];
        });
    }
}

void hghubx_ios_native_player_free_string(char *ptr) {
    if (ptr != NULL) {
        free(ptr);
    }
}

static char *hg_execute_on_main(
    NSString *session,
    NSString *action,
    NSString *urlStr,
    double x,
    double y,
    double w,
    double h
) {
    @autoreleasepool {
        if ([action isEqualToString:@"open"]) {
            WKWebView *webView = gBoundWebView;
            if (webView == nil || webView.superview == nil || urlStr.length == 0) {
                return NULL;
            }
            if (gActivePlayback != nil) {
                [gActivePlayback releasePlayback];
                gActivePlayback = nil;
            }
            HGMpvPlayback *next = [[HGMpvPlayback alloc] initWithSession:session
                                                                     url:urlStr
                                                             decoderMode:(int)llround(x)
                                                                 webView:webView];
            if (next == nil) {
                return NULL;
            }
            gActivePlayback = next;
            return hg_json_cstr([next statusDict]);
        }

        HGMpvPlayback *cur = gActivePlayback;
        BOOL matches = (cur != nil && [cur.session isEqualToString:session]);
        if ([action isEqualToString:@"close"]) {
            if (matches) {
                [cur releasePlayback];
                gActivePlayback = nil;
            }
            char *nullStr = (char *)malloc(5);
            if (nullStr != NULL) memcpy(nullStr, "null", 5);
            return nullStr;
        }
        if (!matches) {
            return NULL;
        }

        if ([action isEqualToString:@"layout"]) {
            [cur setRectX:x y:y w:w h:h];
            char *nullStr = (char *)malloc(5);
            if (nullStr != NULL) memcpy(nullStr, "null", 5);
            return nullStr;
        }
        if ([action isEqualToString:@"fit"]) {
            [cur setFit:(int)llround(x)];
        } else if ([action isEqualToString:@"rotation"]) {
            [cur setRotation:(int)llround(x)];
        } else if ([action isEqualToString:@"play"]) {
            [cur play];
        } else if ([action isEqualToString:@"pause"]) {
            [cur pause];
        } else if ([action isEqualToString:@"seek"]) {
            [cur seekTo:x];
        } else if ([action isEqualToString:@"volume"]) {
            [cur setVolumeValue:x];
        } else if ([action isEqualToString:@"rate"]) {
            [cur setRateValue:x];
        } else if ([action isEqualToString:@"pip"]) {
            // MoltenVK CAMetalLayer does not expose an AVPlayerLayer for system PiP.
            return NULL;
        } else if ([action isEqualToString:@"tracks"]) {
            return hg_json_cstr([cur tracksDict]);
        } else if ([action isEqualToString:@"audio"] || [action isEqualToString:@"subtitle"]) {
            if (![cur selectTrackSubtitle:[action isEqualToString:@"subtitle"] trackId:(int)llround(x)]) {
                return NULL;
            }
        } else if ([action isEqualToString:@"hwdec"]) {
            if (![cur setDecoderModeValue:(int)llround(x)]) {
                return NULL;
            }
            return hg_json_cstr([cur statsDict]);
        } else if ([action isEqualToString:@"stats"]) {
            return hg_json_cstr([cur statsDict]);
        } else if (![action isEqualToString:@"status"]) {
            return NULL;
        }
        return hg_json_cstr([cur statusDict]);
    }
}

char *hghubx_ios_native_player_request(
    const char *session,
    const char *action,
    const char *url,
    double x,
    double y,
    double w,
    double h
) {
    if (session == NULL || action == NULL) return NULL;
    NSString *sessionStr = [NSString stringWithUTF8String:session];
    NSString *actionStr = [NSString stringWithUTF8String:action];
    NSString *urlStr = (url != NULL) ? [NSString stringWithUTF8String:url] : @"";
    if (sessionStr == nil || actionStr == nil) return NULL;

    __block char *out = NULL;
    if ([NSThread isMainThread]) {
        out = hg_execute_on_main(sessionStr, actionStr, urlStr, x, y, w, h);
    } else {
        dispatch_sync(dispatch_get_main_queue(), ^{
            out = hg_execute_on_main(sessionStr, actionStr, urlStr, x, y, w, h);
        });
    }
    return out;
}
