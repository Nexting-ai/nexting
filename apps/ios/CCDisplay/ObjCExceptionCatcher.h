#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// A tiny Objective-C safety net.
///
/// Swift's `do/catch` cannot catch Objective-C `NSException`s (NSRangeException,
/// "Invalid batch updates", etc.) — when one is thrown and nobody catches it with
/// an ObjC `@try/@catch`, the whole process terminates. This helper wraps a block
/// in `@try/@catch` so a Swift caller can run risky UIKit calls and, instead of
/// crashing, get the exception back and self-heal (e.g. `reloadData`).
///
/// IMPORTANT: this is a last-resort net, NOT normal control flow. On the happy
/// path the block runs exactly as before and this returns nil — behaviour is
/// unchanged. It only does something the instant a crash would otherwise happen.
@interface ObjCExceptionCatcher : NSObject

/// Runs `block` synchronously.
/// - Returns: `nil` if the block completed normally, or the caught `NSException`
///   (never re-thrown) if one was raised.
+ (nullable NSException *)catchException:(NS_NOESCAPE void (^)(void))block;

@end

NS_ASSUME_NONNULL_END
