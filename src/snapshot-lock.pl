use strict;
use warnings;
use Fcntl qw(:flock O_RDONLY O_DIRECTORY O_NOFOLLOW);
use File::Basename qw(dirname);
use File::Temp qw(tempdir);
use JSON::PP qw(decode_json encode_json);
use Sys::Hostname qw(hostname);
use Errno qw(ESRCH);

# All snapshot-registry writers lock this stable parent inode while changing
# ownership metadata. The kernel releases flock if this helper is interrupted.
umask 0077;
local $/;
my $owner = decode_json(<STDIN>);
my $operation = shift;
my $path = $owner->{path};
my $parent = dirname($path);
die "Invalid publisher identity" unless $owner->{pid} == getppid() && $owner->{hostname} eq hostname();
sysopen(my $directory, $parent, O_RDONLY | O_DIRECTORY | O_NOFOLLOW) or die "Open lock parent: $!";
flock($directory, LOCK_EX) or die "Lock publisher metadata: $!";
die "Unexpected lock link" if -l $path;
if (-e $path) {
    die "Inspect incomplete lock metadata" unless -f "$path/owner.json" && !-l "$path/owner.json";
    open my $record, '<', "$path/owner.json" or die "Read publisher: $!";
    my $current = decode_json(<$record>);
    close $record;
    for my $key (qw(path owner registry_id hostname name adapter)) {
        die "Another publisher owns this lock" unless defined $current->{$key}
          && defined $owner->{$key} && $current->{$key} eq $owner->{$key};
    }
    if ($operation eq 'release') {
        die "Publisher identity changed" unless $current->{token} eq $owner->{token};
        my $temp = tempdir('.released-XXXXXXXX', DIR => $parent, CLEANUP => 1);
        rename $path, "$temp/claim" or die "Release publisher: $!";
        exit 0;
    }
    my $pid = $current->{pid};
    die "Cannot establish that the prior publisher stopped"
      unless $pid =~ /^\d+$/ && $pid > 0 && !kill(0, $pid) && $! == ESRCH;
    my $history = tempdir('.interrupted-XXXXXXXX', DIR => $parent, CLEANUP => 0);
    rename $path, "$history/claim" or die "Archive interrupted publisher: $!";
}
die "No matching publisher to release" unless $operation eq 'acquire';
mkdir $path, 0700 or die "Acquire publisher: $!";
open my $metadata, '>', "$path/owner.json" or die "Create publisher record: $!";
print {$metadata} encode_json($owner) or die "Write publisher record: $!";
close $metadata or die "Seal publisher record: $!";
