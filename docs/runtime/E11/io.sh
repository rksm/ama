#!/bin/bash
# io.sh NAME: times writing and fsyncing 256 MB, and a CPU loop, logs both.
log=$E11/$1.log
t0=$(perl -MTime::HiRes=time -e 'print time')
perl -e 'my $x=0; for (1..30000000) { $x += $_ } '
t1=$(perl -MTime::HiRes=time -e 'print time')
perl -e 'open(my $f, ">", $ARGV[0]) or die; my $b = "x" x (1<<20); for (1..256) { print $f $b; } $f->flush; use IO::Handle; $f->sync; close $f' $E11/$1.dd
t2=$(perl -MTime::HiRes=time -e 'print time')
cat $E11/$1.dd > /dev/null
t3=$(perl -MTime::HiRes=time -e 'print time')
rm -f $E11/$1.dd
echo "$1 cpu $(perl -e "printf '%.2f', $t1-$t0") write+fsync $(perl -e "printf '%.2f', $t2-$t1") read $(perl -e "printf '%.2f', $t3-$t2")" >> "$E11/io.log"
