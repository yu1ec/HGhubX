#import <AVFoundation/AVFoundation.h>
#import <AVKit/AVKit.h>
#import <CoreMedia/CoreMedia.h>
#import <Foundation/Foundation.h>
#import <QuartzCore/QuartzCore.h>
#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>
#import <math.h>
#import <stdatomic.h>
#import <stdint.h>
#import <stdlib.h>
#import <string.h>

extern void hghubx_ios_media_set_in_process_player(int active);
extern int hghubx_ios_media_allows_background_audio(void);
extern void hghubx_ios_media_ensure_playback_for_in_process_player(int muted);

typedef void (*HGIosNativePipCallback)(int active, int dismissed);

static __weak WKWebView *gBoundWebView = nil;
static HGIosNativePipCallback gPipCallback = NULL;
static _Atomic int gUnderlayActive = 0;

static BOOL gSavedTransparency = NO;
static __weak WKWebView *gTransparentWebView = nil;
static BOOL gSavedWebOpaque = YES;
static UIColor *gSavedWebBg = nil;
static BOOL gSavedScrollOpaque = YES;
static UIColor *gSavedScrollBg = nil;

static void hg_emit_pip_state(int active, int dismissed) {
    HGIosNativePipCallback cb = gPipCallback;
    if (cb == NULL) return;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        cb(active, dismissed);
    });
}

static void hg_apply_webview_transparency(WKWebView *webView) {
    if (webView == nil) return;
    if (!gSavedTransparency || gTransparentWebView != webView) {
        gTransparentWebView = webView;
        gSavedWebOpaque = webView.opaque;
        gSavedWebBg = webView.backgroundColor;
        gSavedScrollOpaque = webView.scrollView.opaque;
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

static NSString *hg_fourcc_codec(FourCharCode code) {
    switch (code) {
        case 'hvc1':
        case 'hev1':
        case 'dvh1':
        case 'dvhe':
            return @"hevc";
        case 'avc1':
        case 'avc3':
            return @"h264";
        case 'av01':
            return @"av1";
        case 'vp09':
            return @"vp9";
        case 'mp4a':
        case 'aac ':
        case 'aach':
        case 'aacp':
            return @"aac";
        case 'ac-3':
            return @"ac3";
        case 'ec-3':
            return @"eac3";
        case 'Opus':
            return @"opus";
        case 'fLaC':
            return @"flac";
        case 'alac':
            return @"alac";
        case '.mp3':
            return @"mp3";
        default: {
            char buf[5];
            buf[0] = (char)((code >> 24) & 0xFF);
            buf[1] = (char)((code >> 16) & 0xFF);
            buf[2] = (char)((code >> 8) & 0xFF);
            buf[3] = (char)(code & 0xFF);
            buf[4] = '\0';
            for (int i = 0; i < 4; i++) {
                if ((unsigned char)buf[i] < 0x20 || (unsigned char)buf[i] > 0x7E) {
                    return @"";
                }
            }
            return [[NSString stringWithUTF8String:buf]
                stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
        }
    }
}

static NSString *hg_color_space_from_desc(CMFormatDescriptionRef desc) {
    if (desc == NULL) return @"";
    CFTypeRef primaries = CMFormatDescriptionGetExtension(desc, kCMFormatDescriptionExtension_ColorPrimaries);
    CFTypeRef transfer = CMFormatDescriptionGetExtension(desc, kCMFormatDescriptionExtension_TransferFunction);
    NSString *space = @"";
    if (primaries != NULL) {
        if (CFEqual(primaries, kCMFormatDescriptionColorPrimaries_ITU_R_2020)) {
            space = @"bt.2020";
        } else if (CFEqual(primaries, kCMFormatDescriptionColorPrimaries_ITU_R_709_2)) {
            space = @"bt.709";
        } else if (CFEqual(primaries, kCMFormatDescriptionColorPrimaries_SMPTE_C)
                   || CFEqual(primaries, kCMFormatDescriptionColorPrimaries_EBU_3213)) {
            space = @"bt.601";
        }
    }
    NSString *tf = @"";
    if (transfer != NULL) {
        if (CFEqual(transfer, kCMFormatDescriptionTransferFunction_SMPTE_ST_2084_PQ)) {
            tf = @"pq";
        } else if (CFEqual(transfer, kCMFormatDescriptionTransferFunction_ITU_R_2100_HLG)) {
            tf = @"hlg";
        } else if (CFEqual(transfer, kCMFormatDescriptionTransferFunction_ITU_R_709_2)) {
            tf = @"sdr";
        }
    }
    if (space.length > 0 && tf.length > 0) {
        return [NSString stringWithFormat:@"%@ / %@", space, tf];
    }
    return space.length > 0 ? space : tf;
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

@interface HGAVPlayback : NSObject <AVPictureInPictureControllerDelegate>
@property (nonatomic, copy) NSString *session;
@property (nonatomic, copy) NSString *protocol;
@property (nonatomic, weak) WKWebView *webView;
@property (nonatomic, strong) UIView *containerView;
@property (nonatomic, strong) AVPlayerLayer *playerLayer;
@property (nonatomic, strong) AVPlayer *player;
@property (nonatomic, strong) AVPlayerItem *item;
@property (nonatomic, strong) AVPictureInPictureController *pipController;
@property (nonatomic, strong) NSArray<id<NSObject>> *observers;
@property (nonatomic, assign) BOOL hasRect;
@property (nonatomic, assign) double rectX;
@property (nonatomic, assign) double rectY;
@property (nonatomic, assign) double rectW;
@property (nonatomic, assign) double rectH;
@property (nonatomic, assign) int fitMode;
@property (nonatomic, assign) int rotationDeg;
@property (nonatomic, assign) BOOL wantPlay;
@property (nonatomic, assign) float desiredRate;
@property (nonatomic, assign) float desiredVolume;
@property (nonatomic, assign) BOOL desiredMuted;
@property (nonatomic, assign) BOOL reachedEnd;
@property (nonatomic, assign) BOOL failed;
@property (nonatomic, assign) BOOL pipActive;
@property (nonatomic, assign) BOOL restoringFromPip;
@property (nonatomic, assign) BOOL released;
@property (nonatomic, strong) NSMutableArray<AVMediaSelectionOption *> *audioOptions;
@property (nonatomic, strong) NSMutableArray<AVMediaSelectionOption *> *subtitleOptions;

- (instancetype)initWithSession:(NSString *)session url:(NSString *)urlStr webView:(WKWebView *)webView;
- (void)applyLayout;
- (void)setRectX:(double)x y:(double)y w:(double)w h:(double)h;
- (void)setFit:(int)fit;
- (void)setRotation:(int)deg;
- (void)play;
- (void)pause;
- (void)seekTo:(double)seconds;
- (void)setVolumeValue:(double)vol;
- (void)setRateValue:(double)rate;
- (BOOL)togglePip:(BOOL)wantStart;
- (NSDictionary *)tracksDict;
- (BOOL)selectTrackSubtitle:(BOOL)isSubtitle trackId:(int)trackId;
- (NSDictionary *)statusDict;
- (NSDictionary *)statsDict;
- (void)releasePlayback;
@end

@implementation HGAVPlayback

- (instancetype)initWithSession:(NSString *)session url:(NSString *)urlStr webView:(WKWebView *)webView {
    self = [super init];
    if (!self) return nil;

    NSURL *mediaUrl = [NSURL URLWithString:urlStr];
    UIView *superview = webView.superview;
    if (mediaUrl == nil || webView == nil || superview == nil) {
        return nil;
    }

    _session = [session copy];
    BOOL isHls = ([urlStr rangeOfString:@"/hls?"].location != NSNotFound);
    _protocol = isHls ? @"hls" : @"direct";
    _webView = webView;
    _desiredRate = 1.0f;
    _desiredVolume = 1.0f;
    _desiredMuted = NO;
    _fitMode = 0;
    _rotationDeg = 0;
    _audioOptions = [NSMutableArray array];
    _subtitleOptions = [NSMutableArray array];

    NSMutableDictionary<NSString *, id> *assetOpts = [NSMutableDictionary dictionary];
    assetOpts[AVURLAssetPreferPreciseDurationAndTimingKey] = @NO;
    if (isHls) {
        if (@available(iOS 17.0, *)) {
            assetOpts[AVURLAssetOverrideMIMETypeKey] = @"application/vnd.apple.mpegurl";
        }
    }
    AVURLAsset *asset = [AVURLAsset URLAssetWithURL:mediaUrl options:assetOpts];
    AVPlayerItem *item = [AVPlayerItem playerItemWithAsset:asset];
    item.preferredForwardBufferDuration = 30.0;
    item.audioTimePitchAlgorithm = AVAudioTimePitchAlgorithmTimeDomain;

    AVPlayer *player = [AVPlayer playerWithPlayerItem:item];
    player.automaticallyWaitsToMinimizeStalling = YES;
    player.allowsExternalPlayback = NO;
    player.preventsDisplaySleepDuringVideoPlayback = YES;
    player.actionAtItemEnd = AVPlayerActionAtItemEndPause;
    if (@available(iOS 16.0, *)) {
        player.defaultRate = 1.0f;
    }

    UIView *container = [[UIView alloc] initWithFrame:CGRectZero];
    container.backgroundColor = [UIColor blackColor];
    container.clipsToBounds = YES;
    container.userInteractionEnabled = NO;
    container.alpha = 0.0;
    container.accessibilityElementsHidden = YES;

    AVPlayerLayer *layer = [AVPlayerLayer playerLayerWithPlayer:player];
    layer.videoGravity = AVLayerVideoGravityResizeAspect;
    layer.backgroundColor = [UIColor blackColor].CGColor;
    [container.layer addSublayer:layer];
    [superview insertSubview:container belowSubview:webView];

    _item = item;
    _player = player;
    _containerView = container;
    _playerLayer = layer;

    if ([AVPictureInPictureController isPictureInPictureSupported]) {
        AVPictureInPictureController *pip = [[AVPictureInPictureController alloc] initWithPlayerLayer:layer];
        if (pip != nil) {
            pip.delegate = self;
            _pipController = pip;
        }
    }

    __weak HGAVPlayback *weakSelf = self;
    NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
    id<NSObject> obsEnd = [nc addObserverForName:AVPlayerItemDidPlayToEndTimeNotification
                                          object:item
                                           queue:[NSOperationQueue mainQueue]
                                      usingBlock:^(NSNotification *note) {
                                          (void)note;
                                          HGAVPlayback *strong = weakSelf;
                                          if (!strong || strong.released) return;
                                          strong.reachedEnd = YES;
                                          strong.wantPlay = NO;
                                      }];
    id<NSObject> obsFail = [nc addObserverForName:AVPlayerItemFailedToPlayToEndTimeNotification
                                           object:item
                                            queue:[NSOperationQueue mainQueue]
                                       usingBlock:^(NSNotification *note) {
                                           (void)note;
                                           HGAVPlayback *strong = weakSelf;
                                           if (!strong || strong.released) return;
                                           strong.failed = YES;
                                           strong.wantPlay = NO;
                                       }];
    id<NSObject> obsBg = [nc addObserverForName:UIApplicationDidEnterBackgroundNotification
                                         object:nil
                                          queue:[NSOperationQueue mainQueue]
                                     usingBlock:^(NSNotification *note) {
                                         (void)note;
                                         HGAVPlayback *strong = weakSelf;
                                         if (!strong || strong.released) return;
                                         if (strong.pipActive) return;
                                         if (strong.wantPlay && !strong.desiredMuted && hghubx_ios_media_allows_background_audio()) {
                                             // Apple TN2166: detach layer in background so iOS preserves audio playback.
                                             strong.playerLayer.player = nil;
                                         } else {
                                             [strong.player pause];
                                         }
                                     }];
    id<NSObject> obsFg = [nc addObserverForName:UIApplicationWillEnterForegroundNotification
                                         object:nil
                                          queue:[NSOperationQueue mainQueue]
                                     usingBlock:^(NSNotification *note) {
                                         (void)note;
                                         HGAVPlayback *strong = weakSelf;
                                         if (!strong || strong.released) return;
                                         if (strong.playerLayer.player != strong.player) {
                                             strong.playerLayer.player = strong.player;
                                         }
                                     }];
    _observers = @[obsEnd, obsFail, obsBg, obsFg];

    hghubx_ios_media_set_in_process_player(1);
    return self;
}

- (BOOL)isLiveStream {
    if (self.item == nil) return NO;
    CMTime dur = self.item.duration;
    return CMTIME_IS_INDEFINITE(dur);
}

- (CGSize)resolvedVideoSize {
    CGSize ps = self.item.presentationSize;
    if (ps.width > 0 && ps.height > 0 && isfinite(ps.width) && isfinite(ps.height)) {
        return ps;
    }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    for (AVPlayerItemTrack *itemTrack in self.item.tracks) {
        AVAssetTrack *track = itemTrack.assetTrack;
        if ([track.mediaType isEqualToString:AVMediaTypeVideo]) {
            CGSize transformed = CGSizeApplyAffineTransform(track.naturalSize, track.preferredTransform);
            CGFloat w = fabs(transformed.width);
            CGFloat h = fabs(transformed.height);
            if (w > 0 && h > 0 && isfinite(w) && isfinite(h)) {
                return CGSizeMake(w, h);
            }
        }
    }
#pragma clang diagnostic pop
    return CGSizeZero;
}

- (void)applyLayout {
    if (self.released || !self.hasRect) return;
    WKWebView *webView = self.webView;
    UIView *superview = webView.superview;
    if (webView == nil || superview == nil) return;

    CGRect webFrame = webView.frame;
    CGFloat w = webFrame.size.width;
    CGFloat h = webFrame.size.height;
    if (w <= 0 || h <= 0) {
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
        self.containerView.alpha = 1.0;
        self.containerView.frame = CGRectMake(webFrame.origin.x + left, webFrame.origin.y + top, boxW, boxH);
        self.playerLayer.position = CGPointMake(boxW * 0.5, boxH * 0.5);
        if (self.rotationDeg == 90) {
            self.playerLayer.bounds = CGRectMake(0.0, 0.0, boxH, boxW);
            self.playerLayer.transform = CATransform3DMakeRotation((CGFloat)M_PI_2, 0.0, 0.0, 1.0);
        } else {
            self.playerLayer.transform = CATransform3DIdentity;
            self.playerLayer.bounds = CGRectMake(0.0, 0.0, boxW, boxH);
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
    self.fitMode = fit;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    if (fit == 1) {
        self.playerLayer.videoGravity = AVLayerVideoGravityResizeAspectFill;
    } else if (fit == 2) {
        self.playerLayer.videoGravity = AVLayerVideoGravityResize;
    } else {
        self.playerLayer.videoGravity = AVLayerVideoGravityResizeAspect;
    }
    [CATransaction commit];
}

- (void)setRotation:(int)deg {
    int normalized = (deg == 90) ? 90 : 0;
    if (self.rotationDeg == normalized) return;
    self.rotationDeg = normalized;
    [self applyLayout];
}

- (void)play {
    if (self.released || self.failed) return;
    if (self.reachedEnd && ![self isLiveStream]) {
        self.reachedEnd = NO;
        [self.player seekToTime:kCMTimeZero toleranceBefore:kCMTimeZero toleranceAfter:kCMTimeZero];
    }
    self.wantPlay = YES;
    hghubx_ios_media_ensure_playback_for_in_process_player(self.desiredMuted ? 1 : 0);
    if (@available(iOS 16.0, *)) {
        self.player.defaultRate = self.desiredRate;
        [self.player play];
    } else {
        [self.player playImmediatelyAtRate:self.desiredRate];
    }
}

- (void)pause {
    if (self.released) return;
    self.wantPlay = NO;
    [self.player pause];
}

- (void)seekTo:(double)seconds {
    if (self.released || self.failed || [self isLiveStream]) return;
    self.reachedEnd = NO;
    CMTime target = CMTimeMakeWithSeconds(fmax(0.0, seconds), 600);
    CMTime tol = CMTimeMakeWithSeconds(0.08, 600);
    [self.player seekToTime:target toleranceBefore:tol toleranceAfter:tol];
}

- (void)setVolumeValue:(double)vol {
    if (self.released) return;
    double clamped = fmax(0.0, fmin(1.0, vol));
    BOOL nowMuted = (clamped <= 0.0001);
    self.desiredVolume = (float)clamped;
    self.desiredMuted = nowMuted;
    // In-process AVPlayer mute/volume adjustment never tears down AVAudioSession.
    self.player.muted = nowMuted;
    self.player.volume = nowMuted ? 0.0f : (float)clamped;
    if (!nowMuted && self.wantPlay) {
        hghubx_ios_media_ensure_playback_for_in_process_player(0);
    }
}

- (void)setRateValue:(double)rate {
    if (self.released) return;
    float clamped = (float)fmax(0.1, fmin(8.0, rate));
    self.desiredRate = clamped;
    if (@available(iOS 16.0, *)) {
        self.player.defaultRate = clamped;
    }
    // Never set player.rate while paused — AVPlayer treats non-zero rate assignment as play().
    if (self.wantPlay && self.player.timeControlStatus != AVPlayerTimeControlStatusPaused) {
        self.player.rate = clamped;
    }
}

- (BOOL)togglePip:(BOOL)wantStart {
    if (self.released || self.pipController == nil) return NO;
    if (wantStart) {
        if (self.pipController.isPictureInPictureActive) return YES;
        if (!self.pipController.isPictureInPicturePossible) return NO;
        [self.pipController startPictureInPicture];
        return YES;
    } else {
        if (self.pipController.isPictureInPictureActive) {
            [self.pipController stopPictureInPicture];
        }
        return YES;
    }
}

- (NSDictionary *)tracksDict {
    NSMutableArray *audio = [NSMutableArray array];
    NSMutableArray *subtitles = [NSMutableArray array];
    [self.audioOptions removeAllObjects];
    [self.subtitleOptions removeAllObjects];

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    AVAsset *asset = self.item.asset;
    AVMediaSelection *selection = self.item.currentMediaSelection;
    AVMediaSelectionGroup *audioGroup = [asset mediaSelectionGroupForMediaCharacteristic:AVMediaCharacteristicAudible];
    if (audioGroup != nil) {
        AVMediaSelectionOption *selectedOpt = [selection selectedMediaOptionInMediaSelectionGroup:audioGroup];
        for (AVMediaSelectionOption *opt in audioGroup.options) {
            NSInteger idx = (NSInteger)self.audioOptions.count;
            [self.audioOptions addObject:opt];
            NSString *title = opt.displayName ?: @"";
            NSString *lang = opt.extendedLanguageTag ?: (opt.locale.localeIdentifier ?: @"");
            [audio addObject:@{
                @"id": @(idx),
                @"title": title,
                @"language": lang,
                @"selected": @(selectedOpt != nil && [opt isEqual:selectedOpt]),
            }];
        }
    }
    AVMediaSelectionGroup *subGroup = [asset mediaSelectionGroupForMediaCharacteristic:AVMediaCharacteristicLegible];
    if (subGroup != nil) {
        AVMediaSelectionOption *selectedOpt = [selection selectedMediaOptionInMediaSelectionGroup:subGroup];
        for (AVMediaSelectionOption *opt in subGroup.options) {
            if ([opt hasMediaCharacteristic:AVMediaCharacteristicContainsOnlyForcedSubtitles]) {
                continue;
            }
            NSInteger idx = (NSInteger)self.subtitleOptions.count;
            [self.subtitleOptions addObject:opt];
            NSString *title = opt.displayName ?: @"";
            NSString *lang = opt.extendedLanguageTag ?: (opt.locale.localeIdentifier ?: @"");
            [subtitles addObject:@{
                @"id": @(idx),
                @"title": title,
                @"language": lang,
                @"selected": @(selectedOpt != nil && [opt isEqual:selectedOpt]),
            }];
        }
    }
#pragma clang diagnostic pop

    return @{
        @"audio": audio,
        @"subtitles": subtitles,
        @"chapters": @[],
    };
}

- (BOOL)selectTrackSubtitle:(BOOL)isSubtitle trackId:(int)trackId {
    if (self.released || self.failed || self.item == nil) return NO;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    AVAsset *asset = self.item.asset;
    AVMediaCharacteristic characteristic = isSubtitle ? AVMediaCharacteristicLegible : AVMediaCharacteristicAudible;
    AVMediaSelectionGroup *group = [asset mediaSelectionGroupForMediaCharacteristic:characteristic];
#pragma clang diagnostic pop
    if (group == nil) return NO;
    if (isSubtitle && trackId == -1) {
        [self.item selectMediaOption:nil inMediaSelectionGroup:group];
        return YES;
    }
    NSArray<AVMediaSelectionOption *> *list = isSubtitle ? self.subtitleOptions : self.audioOptions;
    if (trackId < 0 || (NSUInteger)trackId >= list.count) {
        [self tracksDict];
        list = isSubtitle ? self.subtitleOptions : self.audioOptions;
    }
    if (trackId < 0 || (NSUInteger)trackId >= list.count) return NO;
    [self.item selectMediaOption:list[(NSUInteger)trackId] inMediaSelectionGroup:group];
    return YES;
}

- (NSDictionary *)statusDict {
    BOOL itemFailed = (self.item.status == AVPlayerItemStatusFailed || self.player.status == AVPlayerStatusFailed);
    if (itemFailed) {
        self.failed = YES;
    }
    BOOL ready = (self.item.status == AVPlayerItemStatusReadyToPlay) && !self.failed;
    BOOL live = [self isLiveStream];

    double timeSecs = 0.0;
    CMTime cur = self.player.currentTime;
    if (CMTIME_IS_NUMERIC(cur)) {
        double v = CMTimeGetSeconds(cur);
        if (isfinite(v) && v >= 0.0) timeSecs = v;
    }

    double durSecs = 0.0;
    if (!live) {
        CMTime dur = self.item.duration;
        if (CMTIME_IS_NUMERIC(dur)) {
            double d = CMTimeGetSeconds(dur);
            if (isfinite(d) && d > 0.0) durSecs = d;
        }
    }

    CGSize sz = [self resolvedVideoSize];
    BOOL paused = !self.wantPlay
        || self.player.timeControlStatus == AVPlayerTimeControlStatusPaused
        || self.reachedEnd
        || self.failed;

    return @{
        @"time": @(timeSecs),
        @"duration": @(durSecs),
        @"paused": @(paused),
        @"ended": @(self.reachedEnd),
        @"ready": @(ready),
        @"error": @(self.failed),
        @"width": @((int)llround(sz.width)),
        @"height": @((int)llround(sz.height)),
        @"live": @(live),
    };
}

- (NSDictionary *)statsDict {
    NSString *videoCodec = @"";
    NSString *audioCodec = @"";
    NSString *colorSpace = @"";
    double fps = 0.0;
    CGSize sz = [self resolvedVideoSize];

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    for (AVPlayerItemTrack *itemTrack in self.item.tracks) {
        if (!itemTrack.isEnabled) continue;
        AVAssetTrack *track = itemTrack.assetTrack;
        NSArray *descs = track.formatDescriptions;
        CMFormatDescriptionRef desc = (descs.count > 0) ? (__bridge CMFormatDescriptionRef)descs.firstObject : NULL;
        if ([track.mediaType isEqualToString:AVMediaTypeVideo] && videoCodec.length == 0) {
            if (desc != NULL) {
                videoCodec = hg_fourcc_codec(CMFormatDescriptionGetMediaSubType(desc));
                colorSpace = hg_color_space_from_desc(desc);
            }
            float rate = track.nominalFrameRate;
            if (isfinite(rate) && rate > 0.0f) {
                fps = round((double)rate * 10.0) / 10.0;
            }
        } else if ([track.mediaType isEqualToString:AVMediaTypeAudio] && audioCodec.length == 0) {
            if (desc != NULL) {
                audioCodec = hg_fourcc_codec(CMFormatDescriptionGetMediaSubType(desc));
            }
        }
    }
#pragma clang diagnostic pop

    double curSecs = 0.0;
    CMTime cur = self.player.currentTime;
    if (CMTIME_IS_NUMERIC(cur)) {
        double v = CMTimeGetSeconds(cur);
        if (isfinite(v) && v >= 0.0) curSecs = v;
    }
    double bufferedAhead = 0.0;
    for (NSValue *rangeVal in self.item.loadedTimeRanges) {
        CMTimeRange range = rangeVal.CMTimeRangeValue;
        double start = CMTimeGetSeconds(range.start);
        double len = CMTimeGetSeconds(range.duration);
        if (!isfinite(start) || !isfinite(len) || len <= 0.0) continue;
        double end = start + len;
        if (curSecs >= start - 0.5 && end > curSecs) {
            double ahead = end - curSecs;
            if (ahead > bufferedAhead) bufferedAhead = ahead;
        }
    }

    NSInteger dropped = 0;
    AVPlayerItemAccessLog *log = self.item.accessLog;
    for (AVPlayerItemAccessLogEvent *ev in log.events) {
        if (ev.numberOfDroppedVideoFrames > 0) {
            dropped += ev.numberOfDroppedVideoFrames;
        }
    }

    return @{
        @"engine": @"avplayer",
        @"decoderMode": @"auto",
        @"hardware": @YES,
        @"decoder": @"VideoToolbox",
        @"videoCodec": videoCodec,
        @"audioCodec": audioCodec,
        @"width": @((int)llround(sz.width)),
        @"height": @((int)llround(sz.height)),
        @"fps": @(fps),
        @"droppedFrames": @(dropped),
        @"bufferedSecs": @(round(bufferedAhead * 10.0) / 10.0),
        @"colorSpace": colorSpace,
        @"protocol": self.protocol ?: @"direct",
    };
}

#pragma mark - AVPictureInPictureControllerDelegate

- (void)pictureInPictureControllerDidStartPictureInPicture:(AVPictureInPictureController *)controller {
    (void)controller;
    self.pipActive = YES;
    self.restoringFromPip = NO;
    hg_emit_pip_state(1, 0);
}

- (void)pictureInPictureController:(AVPictureInPictureController *)controller
    restoreUserInterfaceForPictureInPictureStopWithCompletionHandler:(void (^)(BOOL restored))completionHandler {
    (void)controller;
    self.restoringFromPip = YES;
    if (completionHandler) completionHandler(YES);
}

- (void)pictureInPictureControllerDidStopPictureInPicture:(AVPictureInPictureController *)controller {
    (void)controller;
    BOOL dismissed = !self.restoringFromPip;
    self.restoringFromPip = NO;
    self.pipActive = NO;
    hg_emit_pip_state(0, dismissed ? 1 : 0);
}

- (void)pictureInPictureController:(AVPictureInPictureController *)controller
    failedToStartPictureInPictureWithError:(NSError *)error {
    (void)controller;
    (void)error;
    self.pipActive = NO;
    self.restoringFromPip = NO;
    hg_emit_pip_state(0, 0);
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

    if (self.pipController != nil) {
        if (self.pipController.isPictureInPictureActive) {
            [self.pipController stopPictureInPicture];
        }
        self.pipController.delegate = nil;
        self.pipController = nil;
    }
    if (self.pipActive) {
        self.pipActive = NO;
        hg_emit_pip_state(0, 0);
    }

    [self.player pause];
    self.playerLayer.player = nil;
    [self.player replaceCurrentItemWithPlayerItem:nil];
    [self.playerLayer removeFromSuperlayer];
    [self.containerView removeFromSuperview];
    self.playerLayer = nil;
    self.containerView = nil;
    self.player = nil;
    self.item = nil;
    [self.audioOptions removeAllObjects];
    [self.subtitleOptions removeAllObjects];

    hghubx_ios_media_set_in_process_player(0);
    if (self.hasRect) {
        hg_restore_webview_transparency(self.webView);
    }
}

@end

static HGAVPlayback *gActivePlayback = nil;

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
            HGAVPlayback *next = [[HGAVPlayback alloc] initWithSession:session url:urlStr webView:webView];
            if (next == nil) {
                return NULL;
            }
            gActivePlayback = next;
            return hg_json_cstr([next statusDict]);
        }

        HGAVPlayback *cur = gActivePlayback;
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
            BOOL ok = [cur togglePip:(x >= 0.5)];
            return hg_json_cstr(@{ @"ok": @(ok) });
        } else if ([action isEqualToString:@"tracks"]) {
            return hg_json_cstr([cur tracksDict]);
        } else if ([action isEqualToString:@"audio"] || [action isEqualToString:@"subtitle"]) {
            if (![cur selectTrackSubtitle:[action isEqualToString:@"subtitle"] trackId:(int)llround(x)]) {
                return NULL;
            }
        } else if ([action isEqualToString:@"stats"] || [action isEqualToString:@"hwdec"]) {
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
